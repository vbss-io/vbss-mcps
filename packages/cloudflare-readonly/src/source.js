import { createHash } from "node:crypto";
import { isAuthError } from "./client.js";
import { fetchTraffic, fetchZone, TRAFFIC_METRICS } from "./cloudflare.js";
import { addDays, isPartialWindow, messageOf, parseRange } from "./util.js";

export const CONTRACT_VERSION = 1;

const EXPIRING_DAYS = 14;
const EXPIRED_PATTERN = /expired/i;

function verifyPath(config) {
  return config.accountId === null ? "/user/tokens/verify" : `/accounts/${encodeURIComponent(config.accountId)}/tokens/verify`;
}

function credentialFromVerify(result, now) {
  const status = String(result?.status ?? "unknown").toLowerCase();
  const expiresAt = result?.expires_on ? new Date(result.expires_on).toISOString() : null;
  if (status === "expired") return { state: "expired", expiresAt };
  if (status !== "active") return { state: "unknown", expiresAt };
  if (expiresAt !== null) {
    const remainingMs = Date.parse(expiresAt) - now.getTime();
    if (remainingMs <= 0) return { state: "expired", expiresAt };
    if (remainingMs <= EXPIRING_DAYS * 86400000) return { state: "expiring", expiresAt };
  }
  return { state: "valid", expiresAt };
}

async function checkZone(client, zone, today, secrets) {
  const prefix = `zone.${zone.zoneTag}`;
  const facts = {};
  const problems = [];
  let latest = null;
  try {
    const info = await fetchZone(client, zone.zoneTag);
    facts[`${prefix}.reachable`] = true;
    facts[`${prefix}.name`] = info.name;
    facts[`${prefix}.status`] = info.status;
  } catch (error) {
    facts[`${prefix}.reachable`] = false;
    facts[`${prefix}.error`] = messageOf(error, secrets);
    problems.push(`${zone.zoneTag}/${zone.project}: zone not reachable: ${messageOf(error, secrets)}`);
  }
  const traffic = await fetchTraffic(client, zone.zoneTag, addDays(today, -6), today);
  if (traffic.failed.length > 0) {
    facts[`${prefix}.analyticsOk`] = false;
    facts[`${prefix}.analyticsError`] = traffic.failed[0].message;
    problems.push(`${zone.zoneTag}/${zone.project}: analytics query failed: ${traffic.failed[0].message}`);
  } else {
    facts[`${prefix}.analyticsOk`] = true;
    latest = traffic.days.length > 0 ? traffic.days[traffic.days.length - 1].date : null;
    facts[`${prefix}.latestDataDate`] = latest;
  }
  return { facts, problems, latest };
}

export async function collectSourceHealth({ client, config }, now = new Date()) {
  const secrets = [config.token];
  const today = now.toISOString().slice(0, 10);
  const details = { "token.mode": config.accountId === null ? "user" : "account", zoneCount: config.zones.length };
  const problems = [];
  let credential = { state: "unknown", expiresAt: null };
  let tokenOk = false;
  try {
    const result = await client.get(verifyPath(config));
    credential = credentialFromVerify(result, now);
    details["token.status"] = result?.status ?? null;
    tokenOk = credential.state === "valid" || credential.state === "expiring";
    if (!tokenOk) problems.push(`token verification returned status "${result?.status ?? "unknown"}"`);
  } catch (error) {
    const message = messageOf(error, secrets);
    details["token.error"] = message;
    problems.push(`token verification failed: ${message}`);
    if (isAuthError(error) && EXPIRED_PATTERN.test(message)) credential = { state: "expired", expiresAt: null };
  }
  details["token.ok"] = tokenOk;
  let allZonesOk = true;
  let latestDataDate = null;
  for (const zone of config.zones) {
    if (!tokenOk) {
      details[`zone.${zone.zoneTag}.reachable`] = false;
      details[`zone.${zone.zoneTag}.error`] = "skipped: token verification failed";
      allZonesOk = false;
      continue;
    }
    const result = await checkZone(client, zone, today, secrets);
    Object.assign(details, result.facts);
    problems.push(...result.problems);
    if (result.problems.length > 0) allZonesOk = false;
    if (result.latest !== null && (latestDataDate === null || result.latest > latestDataDate)) {
      latestDataDate = result.latest;
    }
  }
  return {
    contractVersion: CONTRACT_VERSION,
    ok: tokenOk && allZonesOk,
    checkedAt: now.toISOString(),
    credential,
    coverage: { from: null, to: null },
    latestDataAt: latestDataDate === null ? null : `${latestDataDate}T00:00:00.000Z`,
    details,
    problems,
  };
}

function seriesFor(zone, metric, windows, byMonth, failedKeys, today) {
  return {
    metric: metric.metric,
    unit: metric.unit,
    dimensions: { project: zone.project, zone: zone.zoneTag },
    points: windows.map((window) => {
      const value = byMonth.get(window.key)?.[metric.field];
      if (failedKeys.has(window.key) || value === undefined) {
        return { from: window.from, to: window.to, value: null, completeness: "unknown" };
      }
      return {
        from: window.from,
        to: window.to,
        value,
        completeness: isPartialWindow(window, today) ? "partial" : "complete",
      };
    }),
  };
}

function monthlySums(days) {
  const byMonth = new Map();
  for (const day of days) {
    const key = day.date.slice(0, 7);
    if (!byMonth.has(key)) {
      byMonth.set(key, { requests: 0, cachedRequests: 0, pageViews: 0, uniques: 0, threats: 0, bytes: 0 });
    }
    const entry = byMonth.get(key);
    for (const field of Object.keys(entry)) entry[field] += day[field];
  }
  return byMonth;
}

function seriesKey(series) {
  return `${series.dimensions.project}|${series.dimensions.zone}|${series.metric}`;
}

export async function collectSourceSnapshot({ client, config }, { from, to }, now = new Date()) {
  const range = parseRange(from, to);
  const today = now.toISOString().slice(0, 10);
  const series = [];
  const notes = [];
  for (const zone of config.zones) {
    const label = `${zone.zoneTag}/${zone.project}`;
    const traffic = await fetchTraffic(client, zone.zoneTag, range.from, range.to);
    const failedKeys = new Set(traffic.failed.map((window) => window.key));
    for (const window of traffic.failed) {
      notes.push(`${label}: analytics query failed for ${window.key}: ${window.message}`);
    }
    const emptyMonths = traffic.loaded.filter((window) => window.rowCount === 0).map((window) => window.key);
    if (emptyMonths.length > 0) {
      notes.push(`${label}: no analytics rows returned for ${emptyMonths.join(", ")}, reported as unknown`);
      for (const key of emptyMonths) failedKeys.add(key);
    }
    const byMonth = monthlySums(traffic.days);
    for (const metric of TRAFFIC_METRICS) {
      series.push(seriesFor(zone, metric, traffic.windows, byMonth, failedKeys, today));
    }
  }
  if (series.length > 0) {
    notes.push("unique_visitors_daily_sum is the sum of the daily unique visitors, not the unique visitors of the month");
  }
  series.sort((a, b) => {
    const keyA = seriesKey(a);
    const keyB = seriesKey(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  const period = { from: `${range.from}T00:00:00.000Z`, to: `${range.to}T23:59:59.000Z` };
  const revision = createHash("sha256").update(JSON.stringify({ period, series })).digest("hex");
  return {
    contractVersion: CONTRACT_VERSION,
    revision,
    period,
    generatedAt: now.toISOString(),
    series,
    rawRef: null,
    notes,
  };
}
