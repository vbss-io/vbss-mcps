import { createHash } from "node:crypto";
import { buildBoundaryPipeline, buildMetricPipeline, guardMetric, metricKey } from "./metrics.js";
import { buildWindows, isPartial, parseRange, todayIn } from "./period.js";

export const CONTRACT_VERSION = 1;

const MAX_TIME_MS = 60000;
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

async function runAggregate(clientManager, org, metric, pipeline) {
  const db = await clientManager.getDatabase(org, metric.database);
  return db.collection(metric.collection).aggregate(pipeline, { maxTimeMS: MAX_TIME_MS }).toArray();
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

async function boundary(clientManager, orgKey, config, metric, direction) {
  const pipeline = buildBoundaryPipeline(metric, direction);
  guardMetric(config, metric, pipeline);
  const rows = await runAggregate(clientManager, orgKey, metric, pipeline);
  return rows.length === 0 ? null : toIso(rows[0].value);
}

async function checkMetric(clientManager, orgKey, config, metric) {
  const prefix = `${orgKey}.${metricKey(metric)}`;
  const facts = {};
  const problems = [];
  let earliest = null;
  let latest = null;
  try {
    earliest = await boundary(clientManager, orgKey, config, metric, 1);
    latest = await boundary(clientManager, orgKey, config, metric, -1);
    facts[`${prefix}.ok`] = true;
    facts[`${prefix}.earliestDataAt`] = earliest;
    facts[`${prefix}.latestDataAt`] = latest;
  } catch (error) {
    facts[`${prefix}.ok`] = false;
    facts[`${prefix}.error`] = messageOf(error);
    problems.push(`${orgKey}/${metricKey(metric)}: ${messageOf(error)}`);
  }
  return { facts, problems, earliest, latest };
}

export async function collectSourceHealth(clientManager, now = new Date()) {
  const details = {};
  const problems = [];
  let earliest = null;
  let latest = null;
  let allConnected = true;
  let authFailed = false;
  const orgs = metricOrgs(clientManager);
  for (const { key, config } of orgs) {
    const status = await clientManager.testConnection(key);
    details[`${key}.connected`] = status.connected;
    details[`${key}.metrics`] = config.metrics.length;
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
      const result = await checkMetric(clientManager, key, config, metric);
      Object.assign(details, result.facts);
      problems.push(...result.problems);
      if (result.earliest && (earliest === null || result.earliest < earliest)) earliest = result.earliest;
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
    coverage: { from: earliest, to: latest },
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
    const tuple = metric.dimensions.map((_, index) => {
      const raw = doc._id[`d${index}`];
      return raw === undefined || raw === null ? "unknown" : String(raw);
    });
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
  for (const { key, config } of metricOrgs(clientManager)) {
    for (const metric of config.metrics) {
      const label = `${key}/${metricKey(metric)}`;
      const windows = buildWindows(range.fromDay, range.toDay, metric.granularity);
      try {
        const pipeline = buildMetricPipeline(metric, range, timezone, maxRows);
        guardMetric(config, metric, pipeline);
        const documents = await runAggregate(clientManager, key, metric, pipeline);
        const rows = readRows(metric, documents, windows, maxRows, notes);
        series.push(...seriesFor(metric, rows, windows, today, notes));
        for (const row of rows) {
          evidence.push([metric.name, metric.project ?? null, row.tuple, row.period, row.value]);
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
    .update(JSON.stringify({ rows: evidence, failed: failed.sort() }))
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
