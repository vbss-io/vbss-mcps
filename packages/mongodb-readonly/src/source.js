import { createHash } from "node:crypto";
import {
  buildDistinctPipeline,
  buildLatestPipeline,
  buildMetricPipeline,
  guardMetric,
  metricKey,
} from "./metrics.js";
import { addDays, buildWindows, isPartial, parseRange, todayIn } from "./period.js";

export const CONTRACT_VERSION = 1;

const MAX_TIME_MS = 60000;
const HEALTH_MAX_TIME_MS = 15000;
const HEALTH_WINDOW_DAYS = 90;
const DIMENSION_TEXT_LIMIT = 64;
const AUTH_FAILURE_PATTERN = /authentication failed|AuthenticationFailed/i;

function messageOf(error) {
  return error?.message ? String(error.message) : String(error);
}

function metricOrgs(clientManager) {
  return clientManager
    .getOrganizations()
    .map((org) => ({ key: org.key, config: clientManager.getOrgConfig(org.key) }))
    .filter((org) => Array.isArray(org.config.metrics) && org.config.metrics.length > 0);
}

async function runAggregate(clientManager, org, metric, pipeline, maxTimeMS = MAX_TIME_MS) {
  const db = await clientManager.getDatabase(org, metric.database);
  return db.collection(metric.collection).aggregate(pipeline, { maxTimeMS }).toArray();
}

function toIso(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "string") {
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : new Date(time).toISOString();
  }
  return null;
}

function toNumber(value) {
  if (value === null || value === undefined) return null;
  const number = Number(typeof value === "object" ? value.toString() : value);
  return Number.isFinite(number) ? number : null;
}

async function latestDataAt(clientManager, orgKey, config, metric, window, timezone) {
  const pipeline = buildLatestPipeline(metric, window, timezone);
  guardMetric(config, metric, pipeline);
  const rows = await runAggregate(clientManager, orgKey, metric, pipeline, HEALTH_MAX_TIME_MS);
  return rows.length === 0 ? null : toIso(rows[0].value);
}

async function distinctCombinations(clientManager, orgKey, config, metric, window, timezone) {
  const pipeline = buildDistinctPipeline(metric, window, timezone);
  guardMetric(config, metric, pipeline);
  const rows = await runAggregate(clientManager, orgKey, metric, pipeline, HEALTH_MAX_TIME_MS);
  return rows.length === 0 ? 0 : Number(rows[0].distinct);
}

function granularNote(metric) {
  return `dimension too granular (more than ${metric.maxDistinct} distinct values of ${metric.dimensions.join(", ")}`;
}

async function checkMetric(clientManager, orgKey, config, metric, window, timezone) {
  const prefix = `${orgKey}.${metricKey(metric)}`;
  const facts = {};
  const problems = [];
  let latest = null;
  try {
    latest = await latestDataAt(clientManager, orgKey, config, metric, window, timezone);
    if (metric.dimensions.length > 0) {
      const distinct = await distinctCombinations(clientManager, orgKey, config, metric, window, timezone);
      facts[`${prefix}.dimensionsOk`] = distinct <= metric.maxDistinct;
      if (distinct > metric.maxDistinct) {
        problems.push(
          `${orgKey}/${metricKey(metric)}: ${granularNote(metric)} in the last ${HEALTH_WINDOW_DAYS} days, maxDistinct is ${metric.maxDistinct})`
        );
      }
    }
    facts[`${prefix}.ok`] = true;
    facts[`${prefix}.earliestDataAt`] = null;
    facts[`${prefix}.latestDataAt`] = latest;
  } catch (error) {
    facts[`${prefix}.ok`] = false;
    facts[`${prefix}.error`] = messageOf(error);
    problems.push(`${orgKey}/${metricKey(metric)}: ${messageOf(error)}`);
  }
  return { facts, problems, latest };
}

export async function collectSourceHealth(clientManager, now = new Date(), timezone = "UTC") {
  const details = {};
  const problems = [];
  const today = todayIn(now, timezone);
  const window = { fromDay: addDays(today, -HEALTH_WINDOW_DAYS), toDay: addDays(today, 1) };
  let latest = null;
  let allConnected = true;
  let authFailed = false;
  const orgs = metricOrgs(clientManager);
  for (const { key, config } of orgs) {
    const status = await clientManager.testConnection(key);
    details[`${key}.connected`] = status.connected;
    details[`${key}.metrics`] = config.metrics.length;
    details[`${key}.allowlistActive`] = Boolean(config.allowlist);
    if (!config.allowlist) problems.push(`${key}: no allowlist: metrics may read any database`);
    if (!status.connected) {
      allConnected = false;
      if (AUTH_FAILURE_PATTERN.test(status.error ?? "")) authFailed = true;
      problems.push(`${key}: connection failed: ${status.error}`);
      for (const metric of config.metrics) {
        details[`${key}.${metricKey(metric)}.ok`] = false;
        details[`${key}.${metricKey(metric)}.error`] = "skipped: connection failed";
      }
      continue;
    }
    for (const metric of config.metrics) {
      const result = await checkMetric(clientManager, key, config, metric, window, timezone);
      Object.assign(details, result.facts);
      problems.push(...result.problems);
      if (result.latest && (latest === null || result.latest > latest)) latest = result.latest;
    }
  }
  details.organizationCount = orgs.length;
  let state = "valid";
  if (authFailed) state = "expired";
  else if (!allConnected) state = "unknown";
  return {
    contractVersion: CONTRACT_VERSION,
    ok: problems.length === 0,
    checkedAt: now.toISOString(),
    credential: { state, expiresAt: null },
    coverage: { from: null, to: latest },
    latestDataAt: latest,
    details,
    problems,
  };
}

function pointsFor(windows, values, today) {
  return windows.map((window) => {
    const value = values.get(window.key);
    if (value === undefined || value === null) {
      return { from: window.from, to: window.to, value: null, completeness: "unknown" };
    }
    return {
      from: window.from,
      to: window.to,
      value,
      completeness: isPartial(window, today) ? "partial" : "complete",
    };
  });
}

function dimensionsOf(metric, tuple) {
  const dimensions = {};
  metric.dimensions.forEach((field, index) => {
    dimensions[field] = tuple[index];
  });
  if (metric.project) dimensions.project = metric.project;
  return dimensions;
}

function dimensionText(raw) {
  if (raw === undefined || raw === null) return "unknown";
  return String(raw)
    .slice(0, DIMENSION_TEXT_LIMIT)
    .replace(/[\ud800-\udbff]$/, "");
}

function tooGranular(metric, rows) {
  if (metric.dimensions.length === 0) return false;
  return new Set(rows.map((row) => JSON.stringify(row.tuple))).size > metric.maxDistinct;
}

function readRows(metric, documents, windows, maxRows, notes) {
  const label = metricKey(metric);
  const known = new Set(windows.map((window) => window.key));
  let docs = documents;
  if (docs.length > maxRows) {
    docs = docs.slice(0, maxRows);
    notes.push(`${label}: more than ${maxRows} groups returned, the result was truncated and totals may be incomplete`);
  }
  const rows = [];
  let ignored = 0;
  for (const doc of docs) {
    const period = doc._id?.period;
    const value = toNumber(doc.value);
    if (typeof period !== "string" || !known.has(period) || value === null) {
      ignored += 1;
      continue;
    }
    const tuple = metric.dimensions.map((_, index) => dimensionText(doc._id[`d${index}`]));
    rows.push({ period, tuple, value });
  }
  if (ignored > 0) notes.push(`${label}: ${ignored} group(s) ignored because the date or the value could not be read`);
  return rows;
}

function seriesFor(metric, rows, windows, today, notes) {
  const label = metricKey(metric);
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify(row.tuple);
    if (!groups.has(key)) groups.set(key, { tuple: row.tuple, values: new Map() });
    const values = groups.get(key).values;
    values.set(row.period, (values.get(row.period) ?? 0) + row.value);
  }
  if (groups.size === 0) {
    notes.push(`${label}: no data returned for the period`);
    return [
      {
        metric: metric.name,
        unit: metric.unit,
        dimensions: dimensionsOf(metric, metric.dimensions.map(() => "*")),
        points: pointsFor(windows, new Map(), today),
      },
    ];
  }
  return [...groups.values()].map((group) => ({
    metric: metric.name,
    unit: metric.unit,
    dimensions: dimensionsOf(metric, group.tuple),
    points: pointsFor(windows, group.values, today),
  }));
}

function failedSeries(metric, windows, today) {
  return {
    metric: metric.name,
    unit: metric.unit,
    dimensions: dimensionsOf(metric, metric.dimensions.map(() => "*")),
    points: pointsFor(windows, new Map(), today),
  };
}

function compareSeries(a, b) {
  const keyA = `${a.metric}|${JSON.stringify(a.dimensions)}`;
  const keyB = `${b.metric}|${JSON.stringify(b.dimensions)}`;
  if (keyA < keyB) return -1;
  return keyA > keyB ? 1 : 0;
}

export async function collectSourceSnapshot(
  clientManager,
  { from, to },
  { now = new Date(), timezone = "UTC", maxRows = 1000 } = {}
) {
  const range = parseRange(from, to);
  const today = todayIn(now, timezone);
  const series = [];
  const notes = [];
  const evidence = [];
  const failed = [];
  const granular = [];
  for (const { key, config } of metricOrgs(clientManager)) {
    for (const metric of config.metrics) {
      const label = `${key}/${metricKey(metric)}`;
      const windows = buildWindows(range.fromDay, range.toDay, metric.granularity);
      try {
        const pipeline = buildMetricPipeline(metric, range, timezone, maxRows);
        guardMetric(config, metric, pipeline);
        const documents = await runAggregate(clientManager, key, metric, pipeline);
        const rows = readRows(metric, documents, windows, maxRows, notes);
        if (tooGranular(metric, rows)) {
          notes.push(
            `${label}: ${granularNote(metric)} in the window, maxDistinct is ${metric.maxDistinct}); no dimension values emitted`
          );
          granular.push(label);
          series.push(failedSeries(metric, windows, today));
          continue;
        }
        series.push(...seriesFor(metric, rows, windows, today, notes));
        for (const row of rows) {
          evidence.push([key, metric.name, metric.project ?? null, metric.unit, row.tuple, row.period, row.value]);
        }
      } catch (error) {
        notes.push(`${label}: ${messageOf(error)}`);
        failed.push(label);
        series.push(failedSeries(metric, windows, today));
      }
    }
  }
  series.sort(compareSeries);
  evidence.sort((a, b) => {
    const keyA = JSON.stringify(a);
    const keyB = JSON.stringify(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  const revision = createHash("sha256")
    .update(
      JSON.stringify({
        period: { from: range.fromDay, to: range.toDay },
        rows: evidence,
        failed: failed.sort(),
        granular: granular.sort(),
      })
    )
    .digest("hex");
  return {
    contractVersion: CONTRACT_VERSION,
    revision,
    period: { from: range.fromDay, to: range.toDay },
    generatedAt: now.toISOString(),
    series,
    rawRef: null,
    notes,
  };
}
