import { VercelApiError } from "./client.js";
import { errorClass, pathSegment, sanitizeLabel } from "./util.js";

export const MAX_DOMAINS = 25;
export const EXPIRING_DAYS = 14;
const DAY_MS = 86400000;

function daysUntil(ms, nowMs) {
  return typeof ms === "number" && Number.isFinite(ms) ? Math.floor((ms - nowMs) / DAY_MS) : null;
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
  if (apex === null) return null;
  if (cache.has(apex)) return cache.get(apex);
  let days = null;
  try {
    const response = await client.get(`/v5/domains/${pathSegment(apex)}`);
    days = daysUntil(response?.domain?.expiresAt, nowMs);
  } catch {
    days = null;
  }
  cache.set(apex, days);
  return days;
}

export async function inspectProjectDomains({ client, projectId, certs, cache, now }) {
  const nowMs = now.getTime();
  const response = await client.get(`/v9/projects/${pathSegment(projectId)}/domains`, { limit: 100 });
  if (!Array.isArray(response?.domains)) {
    throw new VercelApiError("unrecognized response shape (domains)", { status: 200 });
  }
  const listed = response.domains.filter((item) => typeof item?.name === "string");
  const truncated = response?.pagination?.next !== undefined && response?.pagination?.next !== null;
  const domains = [];
  for (const item of listed.slice(0, MAX_DOMAINS)) {
    const apex = typeof item.apexName === "string" ? item.apexName : null;
    let misconfigured = null;
    let configuredBy = null;
    try {
      const config = await client.get(`/v6/domains/${pathSegment(item.name)}/config`, { projectIdOrName: projectId });
      misconfigured = typeof config?.misconfigured === "boolean" ? config.misconfigured : null;
      configuredBy = typeof config?.configuredBy === "string" ? config.configuredBy : null;
    } catch {
      misconfigured = null;
    }
    domains.push({
      name: item.name,
      label: sanitizeLabel(item.name.replace(/^\*\./, "wildcard.")),
      verified: typeof item.verified === "boolean" ? item.verified : null,
      misconfigured,
      configuredBy,
      certDaysToExpiry: certExpiry(certs, item.name, apex, nowMs),
      registrarDaysToExpiry: await registrarExpiry(client, apex ?? item.name, cache, nowMs),
    });
  }
  return { domains, total: listed.length, truncated: truncated || listed.length > MAX_DOMAINS };
}

export async function collectDomainSeries({ client, resolved, today, now, notes }) {
  if (resolved.length === 0) return [];
  const certResult = await probeCertificates(client);
  if (!certResult.available) notes.push(`certificates unavailable: ${certResult.reason}`);
  const cache = new Map();
  const series = [];
  const point = (value) => {
    const base = { from: today, to: today };
    return value === null ? { ...base, value: null, completeness: "unknown" } : { ...base, value, completeness: "partial" };
  };
  for (const item of resolved) {
    const label = `${item.entry.key}/${item.entry.project}`;
    const dimensions = { project: item.entry.project, vercelProject: item.entry.key };
    let result;
    try {
      result = await inspectProjectDomains({ client, projectId: item.id ?? item.entry.key, certs: certResult.certs, cache, now });
    } catch (error) {
      notes.push(`${label}: domains unavailable: ${errorClass(error, "domains")}`);
      series.push({ metric: "misconfigured_domains", unit: "domains", dimensions, points: [point(null)] });
      continue;
    }
    if (result.truncated) notes.push(`${label}: domain list truncated at ${MAX_DOMAINS} domains`);
    const unchecked = result.domains.some((domain) => domain.misconfigured === null);
    const misconfigured = unchecked ? null : result.domains.filter((domain) => domain.misconfigured).length;
    series.push({ metric: "misconfigured_domains", unit: "domains", dimensions, points: [point(misconfigured)] });
    for (const domain of result.domains) {
      if (domain.label === null) continue;
      const withDomain = { ...dimensions, domain: domain.label };
      if (domain.registrarDaysToExpiry !== null) {
        series.push({ metric: "domain_days_to_expiry", unit: "days", dimensions: withDomain, points: [point(domain.registrarDaysToExpiry)] });
      }
      if (domain.certDaysToExpiry !== null) {
        series.push({ metric: "cert_days_to_expiry", unit: "days", dimensions: withDomain, points: [point(domain.certDaysToExpiry)] });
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
