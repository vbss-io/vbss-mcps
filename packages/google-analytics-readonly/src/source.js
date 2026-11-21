import { listAdminResource, probeAdminApi } from "./admin.js";
import { BREAKDOWNS, BREAKDOWN_KEYS, isSafeEventName, OTHER_LABEL, sanitizeLabel } from "./breakdowns.js";
import { DEFAULT_KEY_EVENTS_TOP } from "./config.js";
import { addDays, dayWindows, formatDay, isPartialWindow, monthWindows, parseRange, todayIn, zonedDayEnd, zonedDayStart } from "./dates.js";
import { fetchRealtimeActiveUsers, fetchReportRows, REALTIME_WINDOW_MINUTES } from "./ga4.js";
import { classifyError, compareStrings, describeTokenFailure, InputError, sha256 } from "./util.js";

export const CONTRACT_VERSION = 1;
export const LAG_DAYS = 2;
export const ATTRIBUTION_LAG_DAYS = 12;
export const MAX_SNAPSHOT_MONTHS = 36;
export const MAX_SNAPSHOT_DAYS = 62;
export const HEALTH_WINDOW_DAYS = 7;

const SNAPSHOT_METRICS = [
  { name: "activeUsers", unit: "users", additive: false },
  { name: "sessions", unit: "sessions", additive: true },
  { name: "newUsers", unit: "users", additive: false },
  { name: "keyEvents", unit: "events", additive: true },
  { name: "engagedSessions", unit: "sessions", additive: true },
  { name: "screenPageViews", unit: "views", additive: true },
  { name: "engagementRate", unit: "ratio", additive: false },
  { name: "averageSessionDuration", unit: "seconds", additive: false },
];
const METRIC_BY_NAME = Object.fromEntries(SNAPSHOT_METRICS.map((metric) => [metric.name, metric]));
const SNAPSHOT_ROW_LIMIT = 10000;

function monthKeyOf(value) {
  if (typeof value !== "string" || !/^\d{6}$/.test(value)) return null;
  return `${value.slice(0, 4)}-${value.slice(4, 6)}`;
}

function dayKeyOf(value) {
  if (typeof value !== "string" || !/^\d{8}$/.test(value)) return null;
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

const GRANULARITIES = {
  month: { dimension: "yearMonth", windows: monthWindows, keyOf: monthKeyOf },
  day: { dimension: "date", windows: dayWindows, keyOf: dayKeyOf },
};

export function snapshotSettings(config) {
  const dimensions = new Set(config.snapshotDimensions ?? []);
  if (config.snapshotChannels) dimensions.add("channel");
  return {
    granularity: config.snapshotGranularity ?? "month",
    dimensions: BREAKDOWN_KEYS.filter((key) => dimensions.has(key)),
    keyEventsTop: config.keyEventsTop ?? DEFAULT_KEY_EVENTS_TOP,
    funnels: config.funnelEvents ?? {},
  };
}

function funnelFor(settings, project) {
  return settings.funnels[project] ?? settings.funnels["*"] ?? null;
}

async function checkProperty(ctx, property, today, settings) {
  const from = formatDay(addDays(today, -HEALTH_WINDOW_DAYS));
  const to = formatDay(today);
  const prefix = property.project;
  const funnel = funnelFor(settings, property.project);
  const facts = { [`${prefix}.propertyId`]: property.id, [`${prefix}.funnelEvents`]: funnel ? funnel.join(",") : "off" };
  const problems = [];
  let latest = null;
  try {
    const result = await fetchReportRows(ctx.client, property.id, {
      from,
      to,
      metrics: ["activeUsers"],
      dimensions: ["date"],
      limit: HEALTH_WINDOW_DAYS + 2,
    });
    facts[`${prefix}.reportOk`] = true;
    facts[`${prefix}.recentDays`] = result.rows.length;
    facts[`${prefix}.quotaTokensConsumed`] = result.quota.consumed;
    facts[`${prefix}.quotaTokensPerDayRemaining`] = result.quota.remaining;
    for (const row of result.rows) {
      const day = dayKeyOf(row.dimensions[0]);
      if (day !== null && (row.metrics[0] ?? 0) > 0 && (latest === null || day > latest)) latest = day;
    }
    facts[`${prefix}.latestDataDay`] = latest;
    await checkRealtime(ctx, property, facts);
    await checkAdmin(ctx, property, facts);
    return { ok: true, facts, problems, latest, error: null };
  } catch (error) {
    const status = error?.status ?? null;
    const errorClass = classifyError(error, "runReport");
    facts[`${prefix}.reportOk`] = false;
    facts[`${prefix}.errorStatus`] = status;
    facts[`${prefix}.error`] = errorClass;
    const hint =
      status === 403
        ? `, grant the service account ${ctx.auth.email} the Viewer role on the property`
        : "";
    problems.push(`${prefix} (${property.id}): report failed (${errorClass})${hint}`);
    await checkAdmin(ctx, property, facts);
    return { ok: false, facts, problems, latest: null, error };
  }
}

async function checkRealtime(ctx, property, facts) {
  const prefix = property.project;
  try {
    const realtime = await fetchRealtimeActiveUsers(ctx.client, property.id);
    facts[`${prefix}.realtimeOk`] = true;
    facts[`${prefix}.realtimeActiveUsers${REALTIME_WINDOW_MINUTES}m`] = realtime.activeUsers;
    facts[`${prefix}.realtimeQuotaTokensConsumed`] = realtime.quota.consumed;
  } catch (error) {
    facts[`${prefix}.realtimeOk`] = false;
    facts[`${prefix}.realtimeActiveUsers${REALTIME_WINDOW_MINUTES}m`] = null;
    facts[`${prefix}.realtimeError`] = classifyError(error, "runRealtimeReport");
  }
}

async function checkAdmin(ctx, property, facts) {
  const prefix = property.project;
  const probe = await probeAdminApi(ctx.client, property.id);
  facts[`${prefix}.adminApi`] = probe.available ? "available" : "unavailable";
  facts[`${prefix}.adminApiError`] = probe.error;
}

export async function collectSourceHealth(ctx) {
  const now = ctx.now();
  const today = new Date(`${todayIn(now, ctx.config.timezone)}T00:00:00Z`);
  const settings = snapshotSettings(ctx.config);
  const details = {
    serviceAccount: ctx.auth.email,
    propertyCount: ctx.config.properties.length,
    snapshotGranularity: settings.granularity,
    snapshotDimensions: settings.dimensions.length > 0 ? settings.dimensions.join(",") : "none",
    keyEventsTop: settings.keyEventsTop,
  };
  const problems = [];
  let credentialState = "valid";
  let tokenOk = true;
  try {
    await ctx.auth.getToken();
  } catch (error) {
    tokenOk = false;
    credentialState = error?.code === "invalid_grant" ? "expired" : "unknown";
    problems.push(`token exchange failed (${describeTokenFailure(error)})`);
  }
  details.tokenOk = tokenOk;
  let latestDataAt = null;
  let allOk = tokenOk;
  if (tokenOk) {
    for (const property of ctx.config.properties) {
      const result = await checkProperty(ctx, property, today, settings);
      Object.assign(details, result.facts);
      problems.push(...result.problems);
      if (!result.ok) allOk = false;
      if (result.latest !== null && (latestDataAt === null || result.latest > latestDataAt)) {
        latestDataAt = result.latest;
      }
      if (result.error?.status === 401) credentialState = "unknown";
    }
  }
  return {
    contractVersion: CONTRACT_VERSION,
    ok: allOk,
    checkedAt: now.toISOString(),
    credential: { state: credentialState, expiresAt: null },
    coverage: { from: null, to: latestDataAt },
    latestDataAt,
    details,
    problems,
  };
}

function pointsFrom(windows, valueOf, today, lagDays, degraded) {
  return windows.map((window) => {
    const value = valueOf(window);
    if (value === null) {
      return { from: window.from, to: window.to, value: null, completeness: "unknown" };
    }
    return {
      from: window.from,
      to: window.to,
      value,
      completeness: degraded || isPartialWindow(window, today, lagDays) ? "partial" : "complete",
    };
  });
}

function groupByPeriod(rows, keyOf) {
  const byPeriod = new Map();
  for (const row of rows) {
    const key = keyOf(row.dimensions[0]);
    if (key !== null) byPeriod.set(key, row.metrics);
  }
  return byPeriod;
}

function degradedBy(report) {
  return report.flags.thresholded || report.flags.sampled || report.flags.otherRow || report.truncated;
}

function canZeroFill(report, skipped) {
  return !report.flags.thresholded && !report.flags.sampled && !report.truncated && skipped === 0;
}

function metricSeries(run, metricDefs, byPeriod, extra, { degraded = false, lagFor = () => LAG_DAYS } = {}) {
  return metricDefs.map((metric, index) => ({
    metric: metric.name,
    unit: metric.unit,
    dimensions: { project: run.project, ...extra },
    points: pointsFrom(
      run.windows,
      (window) => byPeriod.get(window.key)?.[index] ?? null,
      run.today,
      lagFor(metric.name),
      degraded
    ),
  }));
}

async function tracked(run, args) {
  const report = await fetchReportRows(run.ctx.client, run.property.id, args);
  run.quota.requests += 1;
  if (report.quota.consumed !== null) run.quota.tokens = (run.quota.tokens ?? 0) + report.quota.consumed;
  if (report.quota.remaining !== null) run.quota.remaining = report.quota.remaining;
  return report;
}

function mergeMetrics(existing, incoming, metricDefs) {
  return metricDefs.map((metric, index) => {
    const a = existing[index];
    const b = incoming[index];
    if (a === null || a === undefined || b === null || b === undefined) return null;
    return metric.additive ? a + b : null;
  });
}

function groupBreakdown(rows, spec, metricDefs, keyOf) {
  const byLabel = new Map();
  for (const row of rows) {
    const period = keyOf(row.dimensions[0]);
    if (period === null) continue;
    const raw = row.dimensions[1];
    const label = (spec.normalize ?? sanitizeLabel)(raw);
    const periods = byLabel.get(label) ?? new Map();
    const existing = periods.get(period);
    periods.set(period, existing ? mergeMetrics(existing, row.metrics, metricDefs) : row.metrics.slice());
    byLabel.set(label, periods);
  }
  return byLabel;
}

function limitToTop(byLabel, topN, metricDefs) {
  if (topN === null) return byLabel;
  const totalOf = (periods) => [...periods.values()].reduce((sum, metrics) => sum + (metrics[0] ?? 0), 0);
  const ranked = [...byLabel.entries()]
    .filter(([label]) => label !== OTHER_LABEL)
    .sort((a, b) => totalOf(b[1]) - totalOf(a[1]) || compareStrings(a[0], b[0]));
  const kept = new Map(ranked.slice(0, topN));
  const overflow = [...ranked.slice(topN), ...[...byLabel.entries()].filter(([label]) => label === OTHER_LABEL)];
  if (overflow.length === 0) return kept;
  const merged = new Map();
  for (const [, periods] of overflow) {
    for (const [period, metrics] of periods) {
      const existing = merged.get(period);
      merged.set(period, existing ? mergeMetrics(existing, metrics, metricDefs) : metrics.slice());
    }
  }
  kept.set(OTHER_LABEL, merged);
  return kept;
}

async function collectBreakdown(run, key) {
  const spec = BREAKDOWNS[key];
  const metricDefs = spec.metrics ? spec.metrics.map((name) => METRIC_BY_NAME[name]) : SNAPSHOT_METRICS;
  try {
    const report = await tracked(run, {
      from: run.fromDay,
      to: run.toDay,
      metrics: metricDefs.map((metric) => metric.name),
      dimensions: [run.granularity.dimension, spec.dimension],
      limit: SNAPSHOT_ROW_LIMIT,
    });
    run.notes.push(...report.notes.map((note) => `${run.label} ${spec.noteLabel}: ${note}`));
    const byLabel = limitToTop(groupBreakdown(report.rows, spec, metricDefs, run.granularity.keyOf), spec.topN, metricDefs);
    const degraded = degradedBy(report);
    const lagFor = (name) => (key === "channel" && name === "keyEvents" ? ATTRIBUTION_LAG_DAYS : LAG_DAYS);
    for (const [value, periods] of byLabel) {
      run.series.push(...metricSeries(run, metricDefs, periods, { [spec.label]: value }, { degraded, lagFor }));
    }
  } catch (error) {
    run.notes.push(`${run.label}: ${spec.noteLabel} breakdown failed (${classifyError(error, "runReport")})`);
  }
}

function eventTotals(rows, keyOf, run) {
  const byName = new Map();
  let skipped = 0;
  for (const row of rows) {
    const period = keyOf(row.dimensions[0]);
    const name = row.dimensions[1];
    if (period === null) continue;
    if (!isSafeEventName(name)) {
      skipped += 1;
      continue;
    }
    const periods = byName.get(name) ?? new Map();
    const value = row.metrics[0];
    const existing = periods.get(period);
    if (value === null || value === undefined) {
      if (existing === undefined) periods.set(period, null);
    } else {
      periods.set(period, (existing ?? 0) + value);
    }
    byName.set(name, periods);
  }
  if (skipped > 0) run.notes.push(`${run.label}: ${skipped} event rows skipped (unsupported event name format)`);
  return { byName, skipped };
}

async function collectKeyEvents(run) {
  const registered = new Map();
  const admin = await listAdminResource(run.ctx.client, run.property.id, "keyEvents");
  if (admin.available) {
    for (const item of admin.items) registered.set(item.eventName, item.createTime ? item.createTime.slice(0, 10) : null);
  } else {
    run.notes.push(`${run.label}: key event registry unavailable via Admin API (${admin.error}), events without rows stay unknown`);
  }
  try {
    const report = await tracked(run, {
      from: run.fromDay,
      to: run.toDay,
      metrics: ["keyEvents"],
      dimensions: [run.granularity.dimension, "eventName"],
      dimensionFilter: { filter: { fieldName: "isKeyEvent", stringFilter: { matchType: "EXACT", value: "true" } } },
      limit: SNAPSHOT_ROW_LIMIT,
    });
    run.notes.push(...report.notes.map((note) => `${run.label} key events: ${note}`));
    const { byName, skipped } = eventTotals(report.rows, run.granularity.keyOf, run);
    const names = new Set([...byName.keys(), ...registered.keys()]);
    const totalOf = (name) => [...(byName.get(name)?.values() ?? [])].reduce((sum, value) => sum + (value ?? 0), 0);
    const ranked = [...names]
      .sort((a, b) => totalOf(b) - totalOf(a) || compareStrings(a, b))
      .slice(0, run.settings.keyEventsTop);
    const degraded = degradedBy(report);
    const zeroFill = canZeroFill(report, skipped);
    for (const name of ranked) {
      const periods = byName.get(name);
      const createdOn = registered.get(name) ?? null;
      const points = pointsFrom(
        run.windows,
        (window) => {
          if (periods?.has(window.key)) return periods.get(window.key);
          const registeredBefore = createdOn !== null && createdOn <= window.from;
          return zeroFill && registeredBefore && run.basePeriods.has(window.key) ? 0 : null;
        },
        run.today,
        LAG_DAYS,
        degraded
      );
      run.series.push({ metric: "keyEvents", unit: "events", dimensions: { project: run.project, event: name }, points });
    }
  } catch (error) {
    run.notes.push(`${run.label}: key events by name failed (${classifyError(error, "runReport")})`);
  }
}

async function collectFunnel(run, steps) {
  try {
    const report = await tracked(run, {
      from: run.fromDay,
      to: run.toDay,
      metrics: ["activeUsers"],
      dimensions: [run.granularity.dimension, "eventName"],
      dimensionFilter: { filter: { fieldName: "eventName", inListFilter: { values: steps } } },
      limit: SNAPSHOT_ROW_LIMIT,
    });
    run.notes.push(...report.notes.map((note) => `${run.label} funnel: ${note}`));
    const { byName, skipped } = eventTotals(report.rows, run.granularity.keyOf, run);
    const degraded = degradedBy(report);
    const zeroFill = canZeroFill(report, skipped);
    steps.forEach((step, index) => {
      const periods = byName.get(step);
      const firstSeen = periods
        ? [...periods.entries()]
            .filter(([, value]) => value !== null)
            .map(([key]) => key)
            .sort(compareStrings)[0] ?? null
        : null;
      const points = pointsFrom(
        run.windows,
        (window) => {
          if (!periods) return null;
          if (periods.has(window.key)) return periods.get(window.key);
          return zeroFill && firstSeen !== null && window.key >= firstSeen && run.basePeriods.has(window.key) ? 0 : null;
        },
        run.today,
        LAG_DAYS,
        degraded
      );
      run.series.push({
        metric: "activeUsers",
        unit: "users",
        dimensions: { project: run.project, step, step_index: String(index + 1) },
        points,
      });
      if (!periods) run.notes.push(`${run.label}: funnel step ${step} has no rows, it may not be instrumented`);
    });
  } catch (error) {
    run.notes.push(`${run.label}: funnel failed (${classifyError(error, "runReport")})`);
  }
}

function seriesKey(series) {
  const { project, ...rest } = series.dimensions;
  const extra = Object.keys(rest)
    .sort(compareStrings)
    .map((name) => `${name}=${rest[name]}`)
    .join(",");
  return `${project}|${series.metric}|${extra}`;
}

function buildWindows(granularityName, granularity, fromDate, toDate) {
  const windows = granularity.windows(fromDate, toDate);
  if (granularityName === "month" && windows.length > MAX_SNAPSHOT_MONTHS) {
    throw new InputError(`Snapshot period spans ${windows.length} months, the maximum is ${MAX_SNAPSHOT_MONTHS}`);
  }
  if (granularityName === "day" && windows.length > MAX_SNAPSHOT_DAYS) {
    throw new InputError(
      `Snapshot period spans ${windows.length} days, the maximum is ${MAX_SNAPSHOT_DAYS} with GA4_SNAPSHOT_GRANULARITY=day`
    );
  }
  return windows;
}

export async function collectSourceSnapshot(ctx, { from, to }) {
  const now = ctx.now();
  const { fromDate, toDate } = parseRange(from, to);
  const settings = snapshotSettings(ctx.config);
  const granularity = GRANULARITIES[settings.granularity];
  const windows = buildWindows(settings.granularity, granularity, fromDate, toDate);
  const today = todayIn(now, ctx.config.timezone);
  const fromDay = formatDay(fromDate);
  const toDay = formatDay(toDate);
  const metrics = SNAPSHOT_METRICS.map((metric) => metric.name);
  const series = [];
  const notes = [];
  let funnelConfigured = false;
  for (const property of ctx.config.properties) {
    const label = `${property.project} (${property.id})`;
    const run = {
      ctx,
      property,
      label,
      project: property.project,
      settings,
      granularity,
      windows,
      today,
      fromDay,
      toDay,
      notes,
      series,
      basePeriods: new Set(),
      quota: { tokens: null, remaining: null, requests: 0 },
    };
    try {
      const base = await tracked(run, {
        from: fromDay,
        to: toDay,
        metrics,
        dimensions: [granularity.dimension],
        limit: SNAPSHOT_ROW_LIMIT,
      });
      notes.push(...base.notes.map((note) => `${label}: ${note}`));
      if (base.rows.length === 0) notes.push(`${label}: no rows returned for the period`);
      const byPeriod = groupByPeriod(base.rows, granularity.keyOf);
      run.basePeriods = new Set(byPeriod.keys());
      series.push(...metricSeries(run, SNAPSHOT_METRICS, byPeriod, {}, { degraded: degradedBy(base) }));
    } catch (error) {
      notes.push(`${label}: report failed (${classifyError(error, "runReport")})`);
      series.push(...metricSeries(run, SNAPSHOT_METRICS, new Map(), {}));
      continue;
    }
    for (const key of settings.dimensions) await collectBreakdown(run, key);
    if (settings.keyEventsTop > 0) await collectKeyEvents(run);
    const steps = funnelFor(settings, property.project);
    if (steps) {
      funnelConfigured = true;
      await collectFunnel(run, steps);
    }
    if (run.quota.tokens !== null) {
      const remaining = run.quota.remaining === null ? "" : `, ${run.quota.remaining} tokens per day remaining`;
      notes.push(`${label}: quota consumed ${run.quota.tokens} tokens across ${run.quota.requests} requests${remaining}`);
    }
  }
  if (funnelConfigured) {
    notes.push("Funnel series are a proxy: distinct active users per event, not a sequential funnel; users are not additive across periods");
  }
  series.sort((a, b) => compareStrings(seriesKey(a), seriesKey(b)));
  const period = {
    from: zonedDayStart(fromDay, ctx.config.timezone).toISOString(),
    to: zonedDayEnd(toDay, ctx.config.timezone).toISOString(),
  };
  return {
    contractVersion: CONTRACT_VERSION,
    revision: sha256(JSON.stringify({ period, series })),
    period,
    generatedAt: now.toISOString(),
    series,
    rawRef: null,
    notes,
  };
}
