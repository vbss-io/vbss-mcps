import { domainName, enumOrOther, errorClass, hostnameOrNull, pathSegment, validHostname } from "./util.js";
import { CertRow, CertsPage, DomainConfig, DomainRow, DomainsPage, parseBody, RegistrarBody } from "./schemas.js";

export const MAX_DOMAINS = 25;
export const EXPIRING_DAYS = 14;
const DAY_MS = 86400000;
const CONFIGURED_BY = new Set(["A", "CNAME", "dns-01", "http"]);

function daysUntil(ms, nowMs) {
  return Math.floor((ms - nowMs) / DAY_MS);
}

export async function probeDomains(client, projectId) {
  try {
    parseBody(DomainsPage, await client.get(`/v9/projects/${pathSegment(projectId)}/domains`, { limit: 1 }), "domains");
    return { available: true, reason: null };
  } catch (error) {
    return { available: false, reason: errorClass(error, "domains") };
  }
}

export async function probeCertificates(client) {
  try {
    const page = parseBody(CertsPage, await client.get("/v8/certs"), "certificates");
    const certs = [];
    let unreadable = 0;
    for (const row of page.certs) {
      const parsed = CertRow.safeParse(row);
      if (parsed.success) certs.push(parsed.data);
      else unreadable += 1;
    }
    return { available: true, reason: null, certs, unreadable };
  } catch (error) {
    return { available: false, reason: errorClass(error, "certificates"), certs: [], unreadable: 0 };
  }
}

function certCovers(cert, domain, apex) {
  return cert.cns.some((name) => name === domain || (apex !== null && name === `*.${apex}`));
}

function certExpiry(certs, domain, apex, nowMs) {
  const days = certs.filter((cert) => certCovers(cert, domain, apex)).map((cert) => daysUntil(cert.expiresAt, nowMs));
  return days.length === 0 ? null : Math.max(...days);
}

async function registrarExpiry(client, apex, cache, nowMs) {
  if (apex === null) return { days: null, unknown: false };
  if (cache.has(apex)) return cache.get(apex);
  let result;
  try {
    const body = parseBody(RegistrarBody, await client.get(`/v5/domains/${pathSegment(apex)}`), "registrar");
    const expiresAt = body.domain.expiresAt;
    result = { days: expiresAt === null ? null : daysUntil(expiresAt, nowMs), unknown: false };
  } catch (error) {
    result = { days: null, unknown: error?.status !== 404 };
  }
  cache.set(apex, result);
  return result;
}

async function configOf(client, projectId, name) {
  try {
    const config = parseBody(DomainConfig, await client.get(`/v6/domains/${pathSegment(name)}/config`, { projectIdOrName: projectId }), "domain configuration");
    return { misconfigured: config.misconfigured, configuredBy: enumOrOther(config.configuredBy, CONFIGURED_BY) };
  } catch {
    return { misconfigured: null, configuredBy: null };
  }
}

export async function inspectProjectDomains({ client, projectId, certs, cache, now }) {
  const nowMs = now.getTime();
  const certList = certs.certs;
  const certsUnreadable = !certs.available || certs.unreadable > 0;
  const page = parseBody(DomainsPage, await client.get(`/v9/projects/${pathSegment(projectId)}/domains`, { limit: 100 }), "domains");
  const rows = [];
  let unreadable = 0;
  for (const item of page.domains) {
    const parsed = DomainRow.safeParse(item);
    if (parsed.success) rows.push(parsed.data);
    else unreadable += 1;
  }
  const paged = page.pagination?.next !== undefined && page.pagination?.next !== null;
  const domains = [];
  for (const item of rows.slice(0, MAX_DOMAINS)) {
    const valid = validHostname(item.name);
    const apex = hostnameOrNull(item.apexName) ?? (valid ? item.name : null);
    const config = valid ? await configOf(client, projectId, item.name) : { misconfigured: null, configuredBy: null };
    const registrar = valid ? await registrarExpiry(client, apex, cache, nowMs) : { days: null, unknown: false };
    domains.push({
      name: domainName(item.name),
      label: valid ? item.name.replace(/^\*\./, "wildcard.") : null,
      verified: typeof item.verified === "boolean" ? item.verified : null,
      misconfigured: config.misconfigured,
      configuredBy: config.configuredBy,
      certDaysToExpiry: valid && !certsUnreadable ? certExpiry(certList, item.name, apex, nowMs) : null,
      certUnknown: valid && certsUnreadable,
      registrarDaysToExpiry: registrar.days,
      registrarUnknown: registrar.unknown,
    });
  }
  return { domains, total: rows.length + unreadable, unreadable, truncated: paged || rows.length > MAX_DOMAINS };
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

export function misconfiguredValue(result) {
  if (result.unreadable > 0 || result.truncated) return null;
  if (result.domains.some((domain) => domain.misconfigured === null)) return null;
  return result.domains.filter((domain) => domain.misconfigured).length;
}

export async function collectDomainSeries({ client, resolved, unresolved = [], today, now, notes }) {
  const series = unresolved.flatMap((entry) => unknownDomainSeries(entry, today));
  if (resolved.length === 0) return series;
  const certResult = await probeCertificates(client);
  if (!certResult.available) notes.push(`certificates unavailable: ${certResult.reason}`);
  if (certResult.unreadable > 0) notes.push(`certificates: ${certResult.unreadable} unreadable certificate rows, every certificate series is unknown`);
  const cache = new Map();
  for (const item of resolved) {
    const label = `${item.entry.key}/${item.entry.project}`;
    const dimensions = { project: item.entry.project, vercelProject: item.entry.key };
    let result;
    try {
      result = await inspectProjectDomains({ client, projectId: item.id ?? item.entry.key, certs: certResult, cache, now });
    } catch (error) {
      notes.push(`${label}: domains unavailable: ${errorClass(error, "domains")}`);
      series.push(...unknownDomainSeries(item.entry, today));
      continue;
    }
    if (result.truncated) notes.push(`${label}: domain list truncated at ${MAX_DOMAINS} domains, the misconfigured gauge is unknown`);
    if (result.unreadable > 0) notes.push(`${label}: ${result.unreadable} unreadable domain rows, the misconfigured gauge is unknown`);
    const invalid = result.domains.filter((domain) => domain.label === null).length;
    if (invalid > 0) notes.push(`${label}: ${invalid} domains with invalid names have no per-domain series`);
    const unchecked = result.domains.filter((domain) => domain.label !== null && domain.misconfigured === null).length;
    if (unchecked > 0) notes.push(`${label}: ${unchecked} domain configurations could not be read, the misconfigured gauge is unknown`);
    const registrarUnknown = result.domains.filter((domain) => domain.registrarUnknown).length;
    if (registrarUnknown > 0) notes.push(`${label}: ${registrarUnknown} registrar lookups could not be read, their expiry series are unknown`);
    series.push({ metric: "misconfigured_domains", unit: "domains", dimensions, points: [gaugePoint(today, misconfiguredValue(result))] });
    for (const domain of result.domains) {
      if (domain.label === null) continue;
      const withDomain = { ...dimensions, domain: domain.label };
      if (domain.registrarUnknown || domain.registrarDaysToExpiry !== null) {
        series.push({ metric: "domain_days_to_expiry", unit: "days", dimensions: withDomain, points: [gaugePoint(today, domain.registrarDaysToExpiry)] });
      }
      if (!certResult.available || domain.certUnknown || domain.certDaysToExpiry !== null) {
        series.push({ metric: "cert_days_to_expiry", unit: "days", dimensions: withDomain, points: [gaugePoint(today, domain.certDaysToExpiry)] });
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
