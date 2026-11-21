import { createHash } from "node:crypto";
import { isAuthError } from "./client.js";
import {
  describeSubscription,
  fetchAccountSubscriptions,
  fetchZoneSubscription,
  summarizeAccountSubscriptions,
} from "./billing.js";
import { CERT_EXPIRING_DAYS, fetchCertificatePacks, soonestDays, summarizeCertificates } from "./certs.js";
import { fetchTraffic, fetchZone, TRAFFIC_FIELDS, TRAFFIC_METRICS } from "./cloudflare.js";
import { buildHostSeries, fetchHostTraffic, HOST_METRICS, hostPlaceholderSeries, OTHER_UNMAPPED_HOST, UNMAPPED_HOST_LIMIT } from "./hosts.js";
import { buildR2Series, fetchR2, fetchR2Rows, R2_DATASETS, R2_PRICING } from "./r2.js";
import { buildSecuritySeries, fetchSecurityEvents, securityPlaceholderSeries } from "./security.js";
import {
  adaptiveWindow,
  addDays,
  classifyError,
  isPartialWindow,
  messageOf,
  monthWindows,
  parseRange,
  ratioOf,
  sumNullable,
} from "./util.js";
import { INVALID_HOST, isoOf, parseInstant } from "./validate.js";

export const CONTRACT_VERSION = 1;
export const ACCOUNT_PROJECT = "account";

const EXPIRING_DAYS = 14;
const EXPIRED_PATTERN = /expired/i;
const CREDENTIAL_RANK = { valid: 0, expiring: 1, unknown: 2, expired: 3 };
const HOST_SERIES_NAMES = HOST_METRICS.map((metric) => metric.metric).join(",");
const R2_SERIES_NAMES =
  "r2_storage_bytes,r2_objects,r2_class_a_ops,r2_class_b_ops,r2_bytes_downloaded,r2_bytes_uploaded,r2_storage_gb_month,r2_cost_estimate_usd";

const KNOWN_TOKEN_STATUSES = new Set(["active", "disabled", "expired"]);

function knownStatus(value) {
  const text = String(value).toLowerCase();
  return KNOWN_TOKEN_STATUSES.has(text) ? text : "other";
}

function verifyPath(config) {
  return config.accountId === null ? "/user/tokens/verify" : `/accounts/${encodeURIComponent(config.accountId)}/tokens/verify`;
}

function credentialFromVerify(result, now) {
  const status = String(result?.status ?? "unknown").toLowerCase();
  const expiry = parseInstant(result?.expires_on);
  const expiresAt = expiry === null ? null : isoOf(expiry);
  if (status === "expired") return { state: "expired", expiresAt };
  if (status !== "active") return { state: "unknown", expiresAt };
  if (expiresAt !== null) {
    const remainingMs = expiry - now.getTime();
    if (remainingMs <= 0) return { state: "expired", expiresAt };
    if (remainingMs <= EXPIRING_DAYS * 86400000) return { state: "expiring", expiresAt };
  }
  return { state: "valid", expiresAt };
}

async function verifyToken(client, config, now, { primary, label }) {
  const secrets = client.secrets ?? [config.token];
  const details = {};
  const problems = [];
  let credential = { state: "unknown", expiresAt: null };
  try {
    const result = await client.get(verifyPath(config), undefined, { primary });
    credential = credentialFromVerify(result, now);
    const status = result?.status === undefined || result?.status === null ? null : knownStatus(result.status);
    details[`${label}.status`] = status;
    if (credential.state !== "valid" && credential.state !== "expiring") {
      problems.push(`${label} verification returned status "${status ?? "unknown"}"`);
    }
  } catch (error) {
    const message = messageOf(error, secrets);
    details[`${label}.error`] = message;
    problems.push(`${label} verification failed: ${message}`);
    if (isAuthError(error) && EXPIRED_PATTERN.test(String(error.detail ?? ""))) credential = { state: "expired", expiresAt: null };
  }
  const ok = credential.state === "valid" || credential.state === "expiring";
  details[`${label}.ok`] = ok;
  return { credential, details, problems, ok };
}

function worstCredential(credentials) {
  const state = credentials.reduce((worst, item) => (CREDENTIAL_RANK[item.state] > CREDENTIAL_RANK[worst] ? item.state : worst), "valid");
  const stamps = credentials.map((item) => item.expiresAt).filter(Boolean).sort();
  return { state, expiresAt: stamps[0] ?? null };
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

async function probe(details, key, seriesNames, action) {
  try {
    const value = await action();
    details[key] = "available";
    return { ok: true, value };
  } catch (error) {
    details[key] = `unavailable: ${classifyError(error, key.split(".")[1])}; series: ${seriesNames}`;
    return { ok: false, error };
  }
}

async function probeZoneFeatures(client, config, zone, today, now) {
  const details = {};
  const problems = [];
  const yesterday = addDays(today, -1);
  const prefix = (name) => `series.${name}.${zone.zoneTag}`;
  if (config.features.hosts) {
    const host = await probe(details, prefix("hostTraffic"), HOST_SERIES_NAMES, () =>
      fetchHostTraffic(client, zone.zoneTag, yesterday, today)
    );
    if (host.ok && host.value.cacheProblem !== null) {
      details[prefix("hostCache")] = `unavailable: ${host.value.cacheProblem}; series: host_cache_hit_ratio`;
    }
  }
  if (config.features.security) {
    await probe(details, prefix("securityEvents"), "security_events", () =>
      fetchSecurityEvents(client, zone.zoneTag, yesterday, today)
    );
  }
  if (config.features.certificates) {
    const certs = await probe(details, prefix("sslCertificates"), "ssl_cert_days_to_expiry", () =>
      fetchCertificatePacks(client, zone.zoneTag)
    );
    if (certs.ok) {
      const soonest = soonestDays(summarizeCertificates(certs.value, now.getTime()));
      details[`ssl.${zone.zoneTag}.soonestDaysToExpiry`] = soonest;
      if (soonest !== null && soonest < CERT_EXPIRING_DAYS) {
        problems.push(`${zone.zoneTag}/${zone.project}: edge certificate expires in ${soonest} days`);
      }
    }
  }
  if (config.features.subscriptions) {
    await probe(details, prefix("subscription"), "cf_plan_price_usd,cf_subscription_days_to_renewal", () =>
      fetchZoneSubscription(client, zone.zoneTag)
    );
  }
  return { details, problems };
}

async function probeAccountFeatures(client, config, today) {
  const details = {};
  const yesterday = addDays(today, -1);
  if (config.features.r2) {
    for (const dataset of R2_DATASETS) {
      await probe(details, `series.r2.${dataset}`, R2_SERIES_NAMES, () =>
        fetchR2Rows(client, config.accountId, dataset, yesterday, today)
      );
    }
  }
  if (config.features.subscriptions && config.accountId !== null) {
    await probe(details, "series.accountSubscriptions", "cf_account_subscriptions_price_usd,cf_account_subscription_days_to_renewal", () =>
      fetchAccountSubscriptions(client, config.accountId)
    );
  }
  return { details, problems: [] };
}

export async function collectSourceHealth({ client, config }, now = new Date()) {
  const secrets = client.secrets ?? [config.token];
  const today = now.toISOString().slice(0, 10);
  const splitTokens = config.restToken !== undefined && config.restToken !== config.token;
  const details = {
    "token.mode": config.accountId === null ? "user" : "account",
    "token.split": splitTokens,
    zoneCount: config.zones.length,
    "feature.hostTraffic": config.features.hosts ? "on" : "off: CLOUDFLARE_HOSTS not set",
    "feature.r2": config.features.r2 ? "on" : "off: add r2 to CLOUDFLARE_FEATURES (needs CLOUDFLARE_ACCOUNT_ID)",
    "feature.security": config.features.security ? "on" : "off: not in CLOUDFLARE_FEATURES",
    "feature.certificates": config.features.certificates ? "on" : "off: not in CLOUDFLARE_FEATURES",
    "feature.subscriptions": config.features.subscriptions ? "on" : "off: not in CLOUDFLARE_FEATURES",
  };
  const problems = [];
  const graphqlToken = await verifyToken(client, config, now, { primary: true, label: "token" });
  Object.assign(details, graphqlToken.details);
  problems.push(...graphqlToken.problems);
  const credentials = [graphqlToken.credential];
  let tokenOk = graphqlToken.ok;
  if (splitTokens) {
    const restToken = await verifyToken(client, config, now, { primary: false, label: "restToken" });
    Object.assign(details, restToken.details);
    problems.push(...restToken.problems);
    credentials.push(restToken.credential);
    tokenOk = tokenOk && restToken.ok;
  }
  const credential = worstCredential(credentials);
  details["token.ok"] = tokenOk;
  let allZonesOk = true;
  let featuresOk = true;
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
    const features = await probeZoneFeatures(client, config, zone, today, now);
    Object.assign(details, features.details);
    problems.push(...features.problems);
    if (features.problems.length > 0) featuresOk = false;
  }
  if (tokenOk && config.accountId !== null) {
    Object.assign(details, (await probeAccountFeatures(client, config, today)).details);
  }
  const unavailable = Object.entries(details)
    .filter(([key, value]) => key.startsWith("series.") && typeof value === "string" && value.startsWith("unavailable"))
    .map(([key]) => key.slice("series.".length));
  details["series.unavailable"] = unavailable.join(",");
  return {
    contractVersion: CONTRACT_VERSION,
    ok: tokenOk && allZonesOk && featuresOk,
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
      const entry = byMonth.get(window.key);
      const value = entry === undefined ? null : metric.read(entry);
      if (failedKeys.has(window.key) || value === null) {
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
  const grouped = new Map();
  for (const day of days) {
    const key = day.date.slice(0, 7);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(day);
  }
  const byMonth = new Map();
  for (const [key, list] of grouped) {
    const entry = {};
    for (const field of TRAFFIC_FIELDS) entry[field] = sumNullable(list.map((day) => day[field]));
    byMonth.set(key, entry);
  }
  return byMonth;
}

const ZONE_METRICS = [
  ...TRAFFIC_METRICS.map((item) => ({ metric: item.metric, unit: item.unit, read: (entry) => entry[item.field] })),
  { metric: "cache_hit_ratio", unit: "ratio", read: (entry) => ratioOf(entry.cachedRequests, entry.requests) },
];

function seriesKey(series) {
  const { project, zone = "", ...rest } = series.dimensions;
  const extra = Object.keys(rest)
    .sort()
    .map((key) => rest[key])
    .join("|");
  return `${project}|${zone}|${extra}|${series.metric}`;
}

function pointInTime(today, value, completeness = "complete") {
  return [{ from: today, to: today, value, completeness: value === null ? "unknown" : completeness }];
}

function unavailableNote(label, what, error, resource) {
  return `${label}: ${what} unavailable: ${classifyError(error, resource)}`;
}

async function zoneNameFor(client, zone) {
  try {
    return (await fetchZone(client, zone.zoneTag)).name;
  } catch {
    return null;
  }
}

async function hostSeriesFor({ client, config, zone, range, today, window, notes }) {
  const label = `${zone.zoneTag}/${zone.project}`;
  const earliest = window.earliest;
  const placeholders = () => hostPlaceholderSeries({ zone, range, today, earliest });
  if (window.query === null) {
    notes.push(`${label}: host traffic range is outside the adaptive retention (since ${earliest}), reported as unknown`);
    return placeholders();
  }
  const series = [];
  try {
    const traffic = await fetchHostTraffic(client, zone.zoneTag, window.query.from, window.query.to);
    if (traffic.rows.length === 0) {
      notes.push(`${label}: no host traffic rows returned for ${window.query.from}..${window.query.to}, reported as unknown`);
      series.push(...placeholders());
    }
    const zoneName = await zoneNameFor(client, zone);
    const built = buildHostSeries({ zone, range, today, earliest, hostConfig: config.hosts, zoneName, traffic });
    series.push(...built.series);
    if (built.unmappedCount > 0) {
      notes.push(
        `${label}: ${built.unmappedCount} hosts without a CLOUDFLARE_HOSTS mapping reported under project unmapped (top ${UNMAPPED_HOST_LIMIT} by requests keep their host, the rest are aggregated as ${OTHER_UNMAPPED_HOST})`
      );
    }
    if (built.invalidCount > 0) {
      notes.push(`${label}: ${built.invalidCount} host names failed validation and are grouped under ${INVALID_HOST}`);
    }
    if (built.droppedRows > 0) notes.push(`${label}: ${built.droppedRows} host rows with an invalid date were dropped`);
    if (built.unreadableRows > 0) notes.push(`${label}: ${built.unreadableRows} host rows with unreadable numbers, those values are unknown`);
    if (built.cappedDays > 0) {
      notes.push(`${label}: host traffic reached the row limit on ${built.cappedDays} days, groups missing on those days are unknown and the rest are partial`);
    }
    if (traffic.cacheProblem !== null) notes.push(`${label}: host_cache_hit_ratio unavailable: ${traffic.cacheProblem}`);
  } catch (error) {
    notes.push(unavailableNote(label, HOST_SERIES_NAMES, error, "httpRequestsAdaptiveGroups"));
    series.push(...placeholders());
  }
  return series;
}

async function securitySeriesFor({ client, zone, range, today, window, notes }) {
  const label = `${zone.zoneTag}/${zone.project}`;
  const earliest = window.earliest;
  const placeholders = () => securityPlaceholderSeries({ zone, range, today, earliest });
  if (window.query === null) {
    notes.push(`${label}: security_events range is outside the adaptive retention (since ${earliest}), reported as unknown`);
    return placeholders();
  }
  try {
    const fetched = await fetchSecurityEvents(client, zone.zoneTag, window.query.from, window.query.to);
    const built = buildSecuritySeries({ zone, range, today, earliest, fetched });
    if (fetched.rows.length === 0) {
      notes.push(`${label}: no security events returned for ${window.query.from}..${window.query.to}, no series emitted`);
    }
    if (built.droppedRows > 0) notes.push(`${label}: ${built.droppedRows} security rows with an invalid date were dropped`);
    if (built.unreadableRows > 0) notes.push(`${label}: ${built.unreadableRows} security rows with unreadable numbers, those values are unknown`);
    if (built.cappedDays > 0) {
      notes.push(`${label}: security events reached the row limit on ${built.cappedDays} days, groups missing on those days are unknown and the rest are partial`);
    }
    return built.series;
  } catch (error) {
    notes.push(unavailableNote(label, "security_events", error, "firewallEventsAdaptiveGroups"));
    return placeholders();
  }
}

async function certificateSeriesFor({ client, zone, today, now, notes }) {
  const label = `${zone.zoneTag}/${zone.project}`;
  const dims = { project: zone.project, zone: zone.zoneTag };
  const unknown = () => [
    { metric: "ssl_cert_days_to_expiry", unit: "days", dimensions: { ...dims, cert_type: "unknown" }, points: pointInTime(today, null) },
  ];
  try {
    const summary = summarizeCertificates(await fetchCertificatePacks(client, zone.zoneTag), now.getTime());
    if (summary.length === 0) {
      notes.push(`${label}: no active edge certificate packs returned`);
      return unknown();
    }
    return summary.map((item) => ({
      metric: "ssl_cert_days_to_expiry",
      unit: "days",
      dimensions: { ...dims, cert_type: item.type },
      points: pointInTime(today, item.daysToExpiry),
    }));
  } catch (error) {
    notes.push(unavailableNote(label, "ssl_cert_days_to_expiry", error, "certificate_packs"));
    return unknown();
  }
}

async function subscriptionSeriesFor({ client, zone, today, now, notes }) {
  const label = `${zone.zoneTag}/${zone.project}`;
  const dims = { project: zone.project, zone: zone.zoneTag };
  let described = { monthlyUsd: null, daysToRenewal: null, planName: null, issue: null };
  try {
    described = describeSubscription(await fetchZoneSubscription(client, zone.zoneTag), now.getTime());
    if (described.issue !== null) notes.push(`${label}: subscription ${described.issue}, reported as unknown`);
    if (described.planName !== null) notes.push(`${label}: plan ${described.planName}`);
  } catch (error) {
    notes.push(unavailableNote(label, "cf_plan_price_usd", error, "subscription"));
  }
  return [
    { metric: "cf_plan_price_usd", unit: "usd", dimensions: dims, points: pointInTime(today, described.monthlyUsd) },
    { metric: "cf_subscription_days_to_renewal", unit: "days", dimensions: dims, points: pointInTime(today, described.daysToRenewal) },
  ];
}

async function zoneFeatureSeries({ client, config, zone, range, today, now, notes }) {
  const series = [];
  const includesToday = range.from <= today && today <= range.to;
  const window = adaptiveWindow(range, today);
  if (config.features.hosts) {
    series.push(...(await hostSeriesFor({ client, config, zone, range, today, window, notes })));
  }
  if (config.features.security) {
    series.push(...(await securitySeriesFor({ client, zone, range, today, window, notes })));
  }
  if (includesToday && config.features.certificates) {
    series.push(...(await certificateSeriesFor({ client, zone, today, now, notes })));
  }
  if (includesToday && config.features.subscriptions) {
    series.push(...(await subscriptionSeriesFor({ client, zone, today, now, notes })));
  }
  return series;
}

async function r2SeriesFor({ client, config, range, today, notes }) {
  const r2 = await fetchR2(client, config.accountId, monthWindows(range.from, range.to), today);
  for (const month of r2.months.values()) {
    for (const [dataset, state] of Object.entries(month.datasets)) {
      if (state.problem !== null) notes.push(`r2: ${dataset} ${month.key} unavailable: ${state.problem}`);
      if (state.truncatedDays.size > 0) {
        notes.push(`r2: ${dataset} ${month.key} reached the row limit on ${state.truncatedDays.size} days, those values are partial`);
      }
    }
  }
  if (r2.iaProblem !== null) {
    notes.push(`r2: infrequent access detection unavailable: ${r2.iaProblem}, the estimate is partial`);
  }
  const built = buildR2Series({ range, today, bucketConfig: config.r2Buckets, r2 });
  if (built.buckets.length === 0) notes.push("r2: no bucket data returned, no series emitted");
  if (built.droppedRows > 0) notes.push(`r2: ${built.droppedRows} rows with an invalid date were dropped`);
  if (built.unreadableRows > 0) notes.push(`r2: ${built.unreadableRows} rows with unreadable numbers, those values are unknown`);
  if (built.unclassifiedCount > 0) {
    notes.push(`r2: ${built.unclassifiedCount} operation types are not classified as Class A or B, the estimate is partial`);
  }
  const missing = [...built.estimates.values()].reduce((sum, estimate) => sum + (estimate?.missingBucketDays ?? 0), 0);
  if (missing > 0) notes.push(`r2: ${missing} bucket days without a storage row, counted as zero and the estimate is partial`);
  if (r2.iaDetected === true) notes.push("r2: Infrequent Access storage detected, the estimate covers Standard storage only");
  if (built.series.length > 0) {
    notes.push(
      `r2_cost_estimate_usd is an estimate from ${R2_PRICING.source} (checked ${R2_PRICING.checkedAt}): ${R2_PRICING.storageClass} storage, account-wide free allowance split pro rata across buckets, month points cover the whole calendar month, egress free`
    );
  }
  return built.series;
}

async function accountSubscriptionSeries({ client, config, today, now, notes }) {
  const dims = { project: ACCOUNT_PROJECT };
  const named = (summary) => [
    { metric: "cf_account_subscriptions_price_usd", unit: "usd", dimensions: dims, points: pointInTime(today, summary.monthlyUsd) },
    { metric: "cf_account_subscription_days_to_renewal", unit: "days", dimensions: dims, points: pointInTime(today, summary.daysToRenewal) },
  ];
  try {
    const summary = summarizeAccountSubscriptions(await fetchAccountSubscriptions(client, config.accountId), now.getTime());
    if (summary.issues.length > 0) notes.push(`account subscriptions: ${summary.issues.join(", ")}, reported as unknown`);
    return named(summary);
  } catch (error) {
    notes.push(unavailableNote("account", "cf_account_subscriptions_price_usd", error, "account subscriptions"));
    return named({ monthlyUsd: null, daysToRenewal: null });
  }
}

async function accountFeatureSeries({ client, config, range, today, now, notes }) {
  const series = [];
  if (config.features.r2) series.push(...(await r2SeriesFor({ client, config, range, today, notes })));
  if (config.features.subscriptions && config.accountId !== null && range.from <= today && today <= range.to) {
    series.push(...(await accountSubscriptionSeries({ client, config, today, now, notes })));
  }
  return series;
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
    if (traffic.invalidRows > 0) notes.push(`${label}: ${traffic.invalidRows} analytics rows with an invalid date were dropped`);
    if (traffic.unreadableRows > 0) notes.push(`${label}: ${traffic.unreadableRows} analytics rows with unreadable numbers, those values are unknown`);
    const byMonth = monthlySums(traffic.days);
    for (const metric of ZONE_METRICS) {
      series.push(seriesFor(zone, metric, traffic.windows, byMonth, failedKeys, today));
    }
    series.push(...(await zoneFeatureSeries({ client, config, zone, range, today, now, notes })));
  }
  series.push(...(await accountFeatureSeries({ client, config, range, today, now, notes })));
  if (series.length > 0) {
    notes.push("unique_visitors_daily_sum is the sum of the daily unique visitors, not the unique visitors of the month");
  }
  if (series.some((item) => item.metric.startsWith("host_"))) {
    notes.push("host_* series come from the sampled httpRequestsAdaptiveGroups dataset and differ from the unsampled zone totals; 52x is a subset of 5xx");
  }
  const window = adaptiveWindow(range, today);
  if (range.from < window.earliest && series.some((item) => item.metric.startsWith("host_") || item.metric === "security_events")) {
    notes.push(`host_* and security_events keep about 30 days of history: days before ${window.earliest} are unknown`);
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
