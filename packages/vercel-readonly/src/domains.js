import { VercelApiError } from "./client.js";
import { domainName, enumOrOther, errorClass, hostnameOrNull, pathSegment, validHostname } from "./util.js";

export const MAX_DOMAINS = 25;
export const EXPIRING_DAYS = 14;
const DAY_MS = 86400000;
const CONFIGURED_BY = new Set(["A", "CNAME", "dns-01", "http"]);

function daysUntil(ms, nowMs) {
  return typeof ms === "number" && Number.isFinite(ms) ? Math.floor((ms - nowMs) / DAY_MS) : null;
}

function shapeError() {
  return new VercelApiError("unrecognized response shape (domains)", { status: 200 });
}

export async function probeDomains(client, projectId) {
  try {
    const response = await client.get(`/v9/projects/${pathSegment(projectId)}/domains`, { limit: 1 });
    if (!Array.isArray(response?.domains)) return { available: false, reason: "unrecognized response shape (domains)" };
    return { available: true, reason: null };
  } catch (error) {
    return { available: false, reason: errorClass(error, "domains") };
  }
}

export async function probeCertificates(client) {
  try {
    const response = await client.get("/v8/certs");
    if (!Array.isArray(response?.certs)) return { available: false, reason: "unrecognized response shape (certificates)", certs: [] };
    return { available: true, reason: null, certs: response.certs };
  } catch (error) {
    return { available: false, reason: errorClass(error, "certificates"), certs: [] };
  }
}

function certCovers(cert, domain, apex) {
  const names = Array.isArray(cert?.cns) ? cert.cns : [];
  return names.some((name) => name === domain || (apex !== null && name === `*.${apex}`));
}

function certExpiry(certs, domain, apex, nowMs) {
  const days = certs
    .filter((cert) => certCovers(cert, domain, apex))
    .map((cert) => daysUntil(cert.expiresAt, nowMs))
    .filter((value) => value !== null);
  return days.length === 0 ? null : Math.min(...days);
}

async function registrarExpiry(client, apex, cache, nowMs) {
  if (apex === null) return { days: null, unknown: false };
  if (cache.has(apex)) return cache.get(apex);
  let result;
  try {
    const response = await client.get(`/v5/domains/${pathSegment(apex)}`);
    const expiresAt = response?.domain?.expiresAt;
    if (expiresAt === null || expiresAt === undefined) result = { days: null, unknown: false };
    else {
      const days = daysUntil(expiresAt, nowMs);
      result = { days, unknown: days === null };
    }
  } catch (error) {
    result = { days: null, unknown: error?.status !== 404 };
  }
  cache.set(apex, result);
  return result;
}

export async function inspectProjectDomains({ client, projectId, certs, cache, now }) {
  const nowMs = now.getTime();
  const response = await client.get(`/v9/projects/${pathSegment(projectId)}/domains`, { limit: 100 });
  if (!Array.isArray(response?.domains)) throw shapeError();
  const listed = response.domains.filter((item) => item !== null && typeof item === "object");
  const paged = response?.pagination?.next !== undefined && response?.pagination?.next !== null;
  const domains = [];
  for (const item of listed.slice(0, MAX_DOMAINS)) {
    const valid = validHostname(item.name);
    const apex = hostnameOrNull(item.apexName) ?? (valid ? item.name : null);
    let misconfigured = null;
    let configuredBy = null;
    if (valid) {
      try {
        const config = await client.get(`/v6/domains/${pathSegment(item.name)}/config`, { projectIdOrName: projectId });
        misconfigured = typeof config?.misconfigured === "boolean" ? config.misconfigured : null;
        configuredBy = enumOrOther(config?.configuredBy, CONFIGURED_BY);
      } catch {
        misconfigured = null;
      }
    }
    const registrar = valid ? await registrarExpiry(client, apex, cache, nowMs) : { days: null, unknown: false };
    domains.push({
      name: domainName(item.name),
      label: valid ? item.name.replace(/^\*\./, "wildcard.") : null,
      verified: typeof item.verified === "boolean" ? item.verified : null,
      misconfigured,
      configuredBy,
      certDaysToExpiry: valid ? certExpiry(certs, item.name, apex, nowMs) : null,
      registrarDaysToExpiry: registrar.days,
      registrarUnknown: registrar.unknown,
    });
  }
  return { domains, total: listed.length, truncated: paged || listed.length > MAX_DOMAINS };
}

function gaugePoint(today, value) {
  const base = { from: today, to: today };
  return value === null ? { ...base, value: null, completeness: "unknown" } : { ...base, value, completeness: "partial" };
}

export function unknownDomainSeries(entry, today) {
  return [
    {
      metric: "misconfigured_domains",
      unit: "domains",
      dimensions: { project: entry.project, vercelProject: entry.key },
      points: [gaugePoint(today, null)],
    },
  ];
}

export async function collectDomainSeries({ client, resolved, unresolved = [], today, now, notes }) {
  const series = unresolved.flatMap((entry) => unknownDomainSeries(entry, today));
  if (resolved.length === 0) return series;
  const certResult = await probeCertificates(client);
  if (!certResult.available) notes.push(`certificates unavailable: ${certResult.reason}`);
  const cache = new Map();
  for (const item of resolved) {
    const label = `${item.entry.key}/${item.entry.project}`;
    const dimensions = { project: item.entry.project, vercelProject: item.entry.key };
    let result;
    try {
      result = await inspectProjectDomains({ client, projectId: item.id ?? item.entry.key, certs: certResult.certs, cache, now });
    } catch (error) {
      notes.push(`${label}: domains unavailable: ${errorClass(error, "domains")}`);
      series.push(...unknownDomainSeries(item.entry, today));
      continue;
    }
    if (result.truncated) notes.push(`${label}: domain list truncated at ${MAX_DOMAINS} domains`);
    const invalid = result.domains.filter((domain) => domain.label === null).length;
    if (invalid > 0) notes.push(`${label}: ${invalid} domains with invalid names have no per-domain series`);
    const unchecked = result.domains.some((domain) => domain.misconfigured === null);
    const misconfigured = unchecked ? null : result.domains.filter((domain) => domain.misconfigured).length;
    series.push({ metric: "misconfigured_domains", unit: "domains", dimensions, points: [gaugePoint(today, misconfigured)] });
    for (const domain of result.domains) {
      if (domain.label === null) continue;
      const withDomain = { ...dimensions, domain: domain.label };
      if (domain.registrarUnknown || domain.registrarDaysToExpiry !== null) {
        series.push({ metric: "domain_days_to_expiry", unit: "days", dimensions: withDomain, points: [gaugePoint(today, domain.registrarDaysToExpiry)] });
      }
      if (!certResult.available || domain.certDaysToExpiry !== null) {
        series.push({ metric: "cert_days_to_expiry", unit: "days", dimensions: withDomain, points: [gaugePoint(today, certResult.available ? domain.certDaysToExpiry : null)] });
      }
    }
  }
  return series;
}

export function domainProblems(domains) {
  const problems = [];
  for (const domain of domains) {
    if (domain.misconfigured === true) problems.push(`${domain.name}: misconfigured`);
    for (const [kind, days] of [["registration", domain.registrarDaysToExpiry], ["certificate", domain.certDaysToExpiry]]) {
      if (days !== null && days < EXPIRING_DAYS) problems.push(`${domain.name}: ${kind} expires in ${days} days`);
    }
  }
  return problems;
}

