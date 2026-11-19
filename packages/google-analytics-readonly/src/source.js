import { addDays, formatDay, isPartialWindow, monthWindows, parseRange, todayIn } from "./dates.js";
import { fetchReportRows } from "./ga4.js";
import { compareStrings, messageOf, sha256 } from "./util.js";

export const CONTRACT_VERSION = 1;
export const LAG_DAYS = 2;
export const MAX_SNAPSHOT_MONTHS = 36;
export const HEALTH_WINDOW_DAYS = 7;

const SNAPSHOT_METRICS = [
  { name: "activeUsers", unit: "users" },
  { name: "sessions", unit: "sessions" },
  { name: "newUsers", unit: "users" },
  { name: "keyEvents", unit: "events" },
];
const SNAPSHOT_ROW_LIMIT = 10000;

function describeError(error) {
  const status = error?.status ?? null;
  return { status, code: error?.code ?? null, message: messageOf(error) };
}

async function checkProperty(ctx, property, today) {
  const from = formatDay(addDays(today, -HEALTH_WINDOW_DAYS));
  const to = formatDay(today);
  const prefix = property.project;
  const facts = {};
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
    facts[`${prefix}.propertyId`] = property.id;
    facts[`${prefix}.reportOk`] = true;
    facts[`${prefix}.recentDays`] = result.rows.length;
    for (const row of result.rows) {
      const day = `${row.dimensions[0].slice(0, 4)}-${row.dimensions[0].slice(4, 6)}-${row.dimensions[0].slice(6, 8)}`;
      if ((row.metrics[0] ?? 0) > 0 && (latest === null || day > latest)) latest = day;
    }
    facts[`${prefix}.latestDataDay`] = latest;
    return { ok: true, facts, problems, latest, error: null };
  } catch (error) {
    const info = describeError(error);
    facts[`${prefix}.propertyId`] = property.id;
    facts[`${prefix}.reportOk`] = false;
    facts[`${prefix}.errorStatus`] = info.status;
    facts[`${prefix}.error`] = info.message;
    const hint =
      info.status === 403
        ? `, grant the service account ${ctx.auth.email} the Viewer role on the property`
        : "";
    problems.push(`${prefix} (${property.id}): report failed (${info.status ?? "no status"})${hint}: ${info.message}`);
    return { ok: false, facts, problems, latest: null, error };
  }
}

export async function collectSourceHealth(ctx) {
  const now = ctx.now();
  const today = new Date(`${todayIn(now, ctx.config.timezone)}T00:00:00Z`);
  const details = { serviceAccount: ctx.auth.email, propertyCount: ctx.config.properties.length };
  const problems = [];
  let credentialState = "valid";
  let tokenOk = true;
  try {
    await ctx.auth.getToken();
  } catch (error) {
    tokenOk = false;
    credentialState = error?.code === "invalid_grant" ? "expired" : "unknown";
    problems.push(`token exchange failed: ${messageOf(error)}`);
  }
  details.tokenOk = tokenOk;
  let latestDataAt = null;
  let allOk = tokenOk;
  if (tokenOk) {
    for (const property of ctx.config.properties) {
      const result = await checkProperty(ctx, property, today);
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

function monthKeyOf(value) {
  if (typeof value !== "string" || !/^\d{6}$/.test(value)) return null;
  return `${value.slice(0, 4)}-${value.slice(4, 6)}`;
}

function pointsFor(windows, byMonth, metricIndex, today) {
  return windows.map((window) => {
    const value = byMonth.get(window.key)?.[metricIndex] ?? null;
    if (value === null) {
      return { from: window.from, to: window.to, value: null, completeness: "unknown" };
    }
    return {
      from: window.from,
      to: window.to,
      value,
      completeness: isPartialWindow(window, today, LAG_DAYS) ? "partial" : "complete",
    };
  });
}

function groupByMonth(rows, monthIndex) {
  const byMonth = new Map();
  for (const row of rows) {
    const key = monthKeyOf(row.dimensions[monthIndex]);
    if (key !== null) byMonth.set(key, row.metrics);
  }
  return byMonth;
}

function baseSeries(project, windows, byMonth, today, extraDimensions = {}) {
  return SNAPSHOT_METRICS.map((metric, index) => ({
    metric: metric.name,
    unit: metric.unit,
    dimensions: { project, ...extraDimensions },
    points: pointsFor(windows, byMonth, index, today),
  }));
}

function seriesKey(series) {
  return `${series.dimensions.project}|${series.metric}|${series.dimensions.channel ?? ""}`;
}

export async function collectSourceSnapshot(ctx, { from, to }) {
  const now = ctx.now();
  const { fromDate, toDate } = parseRange(from, to);
  const windows = monthWindows(fromDate, toDate);
  if (windows.length > MAX_SNAPSHOT_MONTHS) {
    throw new Error(`Snapshot period spans ${windows.length} months, the maximum is ${MAX_SNAPSHOT_MONTHS}`);
  }
  const today = todayIn(now, ctx.config.timezone);
  const fromDay = formatDay(fromDate);
  const toDay = formatDay(toDate);
  const metrics = SNAPSHOT_METRICS.map((metric) => metric.name);
  const series = [];
  const notes = [];
  for (const property of ctx.config.properties) {
    const label = `${property.project} (${property.id})`;
    try {
      const base = await fetchReportRows(ctx.client, property.id, {
        from: fromDay,
        to: toDay,
        metrics,
        dimensions: ["yearMonth"],
        limit: SNAPSHOT_ROW_LIMIT,
      });
      notes.push(...base.notes.map((note) => `${label}: ${note}`));
      if (base.rows.length === 0) notes.push(`${label}: no rows returned for the period`);
      series.push(...baseSeries(property.project, windows, groupByMonth(base.rows, 0), today));
    } catch (error) {
      notes.push(`${label}: report failed (${error?.status ?? "no status"}): ${messageOf(error)}`);
      series.push(...baseSeries(property.project, windows, new Map(), today));
      continue;
    }
    if (!ctx.config.snapshotChannels) continue;
    try {
      const channels = await fetchReportRows(ctx.client, property.id, {
        from: fromDay,
        to: toDay,
        metrics,
        dimensions: ["yearMonth", "sessionDefaultChannelGroup"],
        limit: SNAPSHOT_ROW_LIMIT,
      });
      notes.push(...channels.notes.map((note) => `${label} channels: ${note}`));
      const byChannel = new Map();
      for (const row of channels.rows) {
        const channel = row.dimensions[1] || "(not set)";
        if (!byChannel.has(channel)) byChannel.set(channel, []);
        byChannel.get(channel).push(row);
      }
      for (const [channel, rows] of byChannel) {
        series.push(...baseSeries(property.project, windows, groupByMonth(rows, 0), today, { channel }));
      }
    } catch (error) {
      notes.push(`${label}: channel breakdown failed (${error?.status ?? "no status"}): ${messageOf(error)}`);
    }
  }
  series.sort((a, b) => compareStrings(seriesKey(a), seriesKey(b)));
  const period = { from: `${fromDay}T00:00:00.000Z`, to: `${toDay}T23:59:59.000Z` };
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
