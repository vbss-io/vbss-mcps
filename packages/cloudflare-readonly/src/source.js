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
  safeDimension,
  sumNullable,
} from "./util.js";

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
    facts[`${prefix}.status`] = info.status === null ? null : safeDimension(String(info.status));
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
  if (config.hosts.length > 0) {
    const host = await probe(details, prefix("hostTraffic"), HOST_SERIES_NAMES, () =>
      fetchHostTraffic(client, zone.zoneTag, yesterday, today)
    );
    if (host.ok && host.value.cacheProblem !== null) {
      details[prefix("hostCache")] = `unavailable: ${host.value.cacheProblem}; series: host_cache_hit_ratio`;
    }
  }
  await probe(details, prefix("securityEvents"), "security_events", () =>
    fetchSecurityEvents(client, zone.zoneTag, yesterday, today)
  );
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
  await probe(details, prefix("subscription"), "cf_plan_price_usd,cf_subscription_days_to_renewal", () =>
    fetchZoneSubscription(client, zone.zoneTag)
  );
  return { details, problems };
}

async function probeAccountFeatures(client, config, today) {
  const details = {};
  const yesterday = addDays(today, -1);
  for (const dataset of R2_DATASETS) {
    await probe(details, `series.r2.${dataset}`, R2_SERIES_NAMES, () =>
      fetchR2Rows(client, config.accountId, dataset, yesterday, today)
    );
  }
  await probe(details, "series.accountSubscriptions", "cf_account_subscriptions_price_usd,cf_account_subscription_days_to_renewal", () =>
    fetchAccountSubscriptions(client, config.accountId)
  );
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
    "feature.hostTraffic": config.hosts.length > 0 ? "on" : "off: CLOUDFLARE_HOSTS not set",
    "feature.r2": config.accountId !== null ? "on" : "off: CLOUDFLARE_ACCOUNT_ID not set",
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

async function zoneFeatureSeries({ client, config, zone, range, today, now, notes }) {
  const label = `${zone.zoneTag}/${zone.project}`;
  const series = [];
  const dims = { project: zone.project, zone: zone.zoneTag };
  const includesToday = range.from <= today && today <= range.to;
  const window = adaptiveWindow(range, today);
  const earliest = window.earliest;

  if (config.hosts.length > 0) {
    if (window.query === null) {
      notes.push(`${label}: host traffic range is outside the adaptive retention (since ${earliest}), reported as unknown`);
      series.push(...hostPlaceholderSeries({ zone, range, today, earliest }));
    } else {
      try {
        const traffic = await fetchHostTraffic(client, zone.zoneTag, window.query.from, window.query.to);
        if (traffic.rows.length === 0) {
          notes.push(`${label}: no host traffic rows returned for ${window.query.from}..${window.query.to}, reported as unknown`);
          series.push(...hostPlaceholderSeries({ zone, range, today, earliest }));
        }
        const built = buildHostSeries({ zone, range, today, earliest, hostConfig: config.hosts, traffic });
        series.push(...built.series);
        if (built.unmappedCount > 0) {
          notes.push(
            `${label}: ${built.unmappedCount} hosts without a CLOUDFLARE_HOSTS mapping reported under project unmapped (top ${UNMAPPED_HOST_LIMIT} by requests keep their host, the rest are aggregated as ${OTHER_UNMAPPED_HOST})`
          );
        }
        if (built.truncated) notes.push(`${label}: host traffic reached the row limit, values are partial`);
        if (traffic.cacheProblem !== null) {
          notes.push(`${label}: host_cache_hit_ratio unavailable: ${traffic.cacheProblem}`);
        }
      } catch (error) {
        notes.push(unavailableNote(label, HOST_SERIES_NAMES, error, "httpRequestsAdaptiveGroups"));
        series.push(...hostPlaceholderSeries({ zone, range, today, earliest }));
      }
    }
  }

  if (window.query === null) {
    notes.push(`${label}: security_events range is outside the adaptive retention (since ${earliest}), reported as unknown`);
    series.push(...securityPlaceholderSeries({ zone, range, today, earliest }));
  } else {
    try {
      const rows = await fetchSecurityEvents(client, zone.zoneTag, window.query.from, window.query.to);
      const built = buildSecuritySeries({ zone, range, today, earliest, rows });
      series.push(...built.series);
      if (rows.length === 0) notes.push(`${label}: no security events returned for ${window.query.from}..${window.query.to}, no series emitted`);
      if (built.truncated) notes.push(`${label}: security events reached the row limit, values are partial`);
    } catch (error) {
      notes.push(unavailableNote(label, "security_events", error, "firewallEventsAdaptiveGroups"));
      series.push(...securityPlaceholderSeries({ zone, range, today, earliest }));
    }
  }

  if (includesToday) {
    try {
      const summary = summarizeCertificates(await fetchCertificatePacks(client, zone.zoneTag), now.getTime());
      if (summary.length === 0) {
        notes.push(`${label}: no active edge certificate packs returned`);
        series.push({ metric: "ssl_cert_days_to_expiry", unit: "days", dimensions: { ...dims, cert_type: "unknown" }, points: pointInTime(today, null) });
      }
      for (const item of summary) {
        series.push({
          metric: "ssl_cert_days_to_expiry",
          unit: "days",
          dimensions: { ...dims, cert_type: item.type },
          points: pointInTime(today, item.daysToExpiry),
        });
        notes.push(`${label}: ${item.type} edge certificate expires ${item.expiresAt} (hosts: ${item.hosts.join(", ")})`);
      }
    } catch (error) {
      notes.push(unavailableNote(label, "ssl_cert_days_to_expiry", error, "certificate_packs"));
      series.push({ metric: "ssl_cert_days_to_expiry", unit: "days", dimensions: { ...dims, cert_type: "unknown" }, points: pointInTime(today, null) });
    }
    let described = { monthlyUsd: null, daysToRenewal: null, planName: null, issue: null };
    try {
      described = describeSubscription(await fetchZoneSubscription(client, zone.zoneTag), now.getTime());
      if (described.issue !== null) notes.push(`${label}: subscription ${described.issue}, reported as unknown`);
      if (described.planName !== null) notes.push(`${label}: plan ${described.planName}`);
    } catch (error) {
      notes.push(unavailableNote(label, "cf_plan_price_usd", error, "subscription"));
    }
    series.push({ metric: "cf_plan_price_usd", unit: "usd", dimensions: dims, points: pointInTime(today, described.monthlyUsd) });
    series.push({
      metric: "cf_subscription_days_to_renewal",
      unit: "days",
      dimensions: dims,
      points: pointInTime(today, described.daysToRenewal),
    });
  }
  return series;
}

async function accountFeatureSeries({ client, config, range, today, now, notes }) {
  const series = [];
  const r2Months = monthWindows(range.from, range.to);
  const r2 = await fetchR2(client, config.accountId, r2Months, today);
  for (const month of r2.months.values()) {
    for (const [dataset, state] of Object.entries(month.datasets)) {
      if (state.problem !== null) notes.push(`r2: ${dataset} ${month.key} unavailable: ${state.problem}`);
      if (state.truncatedDays.size > 0) {
        notes.push(`r2: ${dataset} ${month.key} reached the row limit on ${state.truncatedDays.size} days, those values are partial`);
      }
    }
  }
  if (r2.iaProblem !== null) notes.push(`r2: infrequent access detection unavailable: ${r2.iaProblem}`);
  const built = buildR2Series({ range, today, bucketConfig: config.r2Buckets, r2 });
  series.push(...built.series);
  if (built.buckets.length === 0) notes.push("r2: no bucket data returned, no series emitted");
  if (built.unclassified.length > 0) {
    notes.push(`r2: operation types not classified as Class A or B, estimate is partial: ${built.unclassified.join(", ")}`);
  }
  if (r2.iaDetected === true) notes.push("r2: Infrequent Access storage detected, the estimate covers Standard storage only");
  if (built.series.length > 0) {
    notes.push(
      `r2_cost_estimate_usd is an estimate from ${R2_PRICING.source} (checked ${R2_PRICING.checkedAt}): ${R2_PRICING.storageClass} storage, account-wide free allowance split pro rata across buckets, month points cover the whole calendar month, egress free`
    );
  }
  if (range.from <= today && today <= range.to) {
    try {
      const summary = summarizeAccountSubscriptions(await fetchAccountSubscriptions(client, config.accountId), now.getTime());
      if (summary.issues.length > 0) notes.push(`account subscriptions: ${summary.issues.join(", ")}, reported as unknown`);
      const dims = { project: ACCOUNT_PROJECT };
      series.push({
        metric: "cf_account_subscriptions_price_usd",
        unit: "usd",
        dimensions: dims,
        points: pointInTime(today, summary.monthlyUsd),
      });
      series.push({
        metric: "cf_account_subscription_days_to_renewal",
        unit: "days",
        dimensions: dims,
        points: pointInTime(today, summary.daysToRenewal),
      });
    } catch (error) {
      notes.push(unavailableNote("account", "cf_account_subscriptions_price_usd", error, "account subscriptions"));
      for (const [metric, unit] of [["cf_account_subscriptions_price_usd", "usd"], ["cf_account_subscription_days_to_renewal", "days"]]) {
        series.push({ metric, unit, dimensions: { project: ACCOUNT_PROJECT }, points: pointInTime(today, null) });
      }
    }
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
    const byMonth = monthlySums(traffic.days);
    for (const metric of ZONE_METRICS) {
      series.push(seriesFor(zone, metric, traffic.windows, byMonth, failedKeys, today));
    }
    series.push(...(await zoneFeatureSeries({ client, config, zone, range, today, now, notes })));
  }
  if (config.accountId !== null) {
    series.push(...(await accountFeatureSeries({ client, config, range, today, now, notes })));
  }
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
