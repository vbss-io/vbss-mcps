import { createHash } from "node:crypto";
import { isConnectionError } from "./connection-error.js";
import { buildMetricPipeline, metricKey } from "./metrics.js";
import { addDays, buildWindows, isPartial, monthEnd, monthStart, parseRange, todayIn } from "./period.js";
import {
  CONTRACT_VERSION,
  TOOL_BUDGET_MS,
  describeErrorRaw as describeError,
  granularNote,
  guard,
  MAX_QUERY_TIME_MS,
  isBudgetTimeout,
  metricOrgs,
  runAggregate,
} from "./source-common.js";

const DIMENSION_TEXT_LIMIT = 64;
const OTHER_GROUP = "(other)";
const REAL_OTHER = "(other: value)";
const WITHHELD_NOTE = "current month withheld until it closes";
const UNREACHABLE_NOTE = "network error";
const NO_DATA_NOTE = "no publishable data for this period";
const BUDGET_NOTE = "time budget exhausted";
const MIN_QUERY_MS = 1000;

function toNumber(value) {
  if (value === null || value === undefined) return null;
  const number = Number(typeof value === "object" ? value.toString() : value);
  return Number.isFinite(number) ? number : null;
}

function pointsFor(windows, values, today, withheld, zeroKeys = null) {
  return windows.map((window) => {
    if (window.key === withheld) return { from: window.from, to: window.to, value: null, completeness: "partial" };
    const found = values.get(window.key);
    const value = (found === undefined || found === null) && zeroKeys?.has(window.key) ? 0 : found;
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
  return String(raw)
    .slice(0, DIMENSION_TEXT_LIMIT)
    .replace(/[\ud800-\udbff]$/, "");
}

function scalarDimension(raw) {
  if (raw === undefined || raw === null) return "unknown";
  if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") return null;
  const text = dimensionText(raw);
  return text === OTHER_GROUP ? REAL_OTHER : text;
}

function tooGranular(metric, rows) {
  if (metric.dimensions.length === 0) return false;
  return new Set(rows.map((row) => row.key)).size > metric.maxDistinct;
}

function readRows(metric, documents, windows, maxRows, notes) {
  const label = metricKey(metric);
  const known = new Set(windows.map((window) => window.key));
  let docs = documents;
  if (docs.length > maxRows) {
    const boundary = docs[maxRows]._id?.period;
    docs = docs.slice(0, maxRows);
    if (docs.length > 0 && docs[docs.length - 1]._id?.period === boundary) {
      docs = docs.filter((doc) => doc._id?.period !== boundary);
    }
    notes.push(`${label}: more than ${maxRows} groups returned, the result was truncated and totals may be incomplete`);
  }
  const rows = [];
  let ignored = false;
  for (const doc of docs) {
    const period = doc._id?.period;
    const value = toNumber(doc.value);
    const count = toNumber(doc.count);
    if (
      typeof period !== "string" ||
      !known.has(period) ||
      value === null ||
      count === null ||
      !Number.isInteger(count) ||
      count < 0
    ) {
      ignored = true;
      continue;
    }
    const raw = metric.dimensions.map((_, index) => doc._id[`d${index}`]);
    const tuple = raw.map(scalarDimension);
    const scalar = tuple.every((item) => item !== null);
    const identity = raw.map((item, index) => (tuple[index] === null ? { raw: item } : tuple[index]));
    rows.push({ period, tuple, scalar, key: JSON.stringify(identity), value, count });
  }
  if (ignored) notes.push(`${label}: groups ignored because the date, the value or the count could not be read`);
  return rows;
}

function mergeRows(rows) {
  const groups = new Map();
  for (const row of rows) {
    const id = JSON.stringify([row.period, row.key]);
    const group = groups.get(id);
    if (group) {
      group.value += row.value;
      group.count += row.count;
    } else {
      groups.set(id, { ...row });
    }
  }
  return [...groups.values()];
}

function emptySeries(metric, view) {
  if (!view.zeroKeys || metric.dimensions.length > 0) return failedSeries(metric, view);
  return { metric: metric.name, unit: metric.unit, dimensions: dimensionsOf(metric, []), points: pointsFor(view.windows, new Map(), view.today, view.withheld, view.zeroKeys) };
}

function seriesFor(metric, rows, view) {
  if (rows.length === 0) return { series: [emptySeries(metric, view)], emitted: [] };
  const minSize = metric.minGroupSize;
  const kept = new Map();
  const others = new Map();
  for (const group of mergeRows(rows)) {
    if (group.scalar && group.count >= minSize) {
      const id = JSON.stringify(group.tuple);
      if (!kept.has(id)) kept.set(id, { tuple: group.tuple, values: new Map() });
      const values = kept.get(id).values;
      values.set(group.period, (values.get(group.period) ?? 0) + group.value);
      continue;
    }
    if (metric.dimensions.length === 0) continue;
    const other = others.get(group.period) ?? { value: 0, count: 0 };
    other.value += group.value;
    other.count += group.count;
    others.set(group.period, other);
  }
  const otherValues = new Map();
  for (const [period, other] of others) {
    if (other.count >= minSize) otherValues.set(period, other.value);
  }
  const groups = [...kept.values()];
  if (otherValues.size > 0) {
    groups.push({ tuple: metric.dimensions.map(() => OTHER_GROUP), values: otherValues });
  }
  if (groups.length === 0 && metric.dimensions.length === 0) groups.push({ tuple: [], values: new Map() });
  if (groups.length === 0) return { series: [failedSeries(metric, view)], emitted: [] };
  const emitted = [];
  const series = groups.map((group) => {
    for (const [period, value] of group.values) emitted.push({ tuple: group.tuple, period, value });
    return {
      metric: metric.name,
      unit: metric.unit,
      dimensions: dimensionsOf(metric, group.tuple),
      points: pointsFor(view.windows, group.values, view.today, view.withheld, view.zeroKeys),
    };
  });
  return { series, emitted };
}

function hasUnpublishedPoint(series, queried) {
  const starts = new Set(queried.map((window) => window.from));
  return series.some((item) => item.points.some((point) => point.value === null && starts.has(point.from)));
}

function failedSeries(metric, view) {
  return {
    metric: metric.name,
    unit: metric.unit,
    dimensions: dimensionsOf(metric, metric.dimensions.map(() => "*")),
    points: pointsFor(view.windows, new Map(), view.today, view.withheld),
  };
}

function withholdsCurrentMonth(metric) {
  return metric.dimensions.length > 0 || metric.minGroupSize > 1;
}

function metricPlan(metric, range, today) {
  if (metric.granularity === "day") {
    const yesterday = addDays(today, -1);
    const toDay = range.toDay < yesterday ? range.toDay : yesterday;
    return { fromDay: range.fromDay, toDay, queryTo: toDay, withheld: null };
  }
  const fromDay = monthStart(range.fromDay);
  const toDay = monthEnd(range.toDay);
  const current = monthStart(today);
  if (!withholdsCurrentMonth(metric) || toDay < current) return { fromDay, toDay, queryTo: toDay, withheld: null };
  return { fromDay, toDay, queryTo: addDays(current, -1), withheld: current.slice(0, 7) };
}

function compareSeries(a, b) {
  const keyA = `${a.metric}|${JSON.stringify(a.dimensions)}`;
  const keyB = `${b.metric}|${JSON.stringify(b.dimensions)}`;
  if (keyA < keyB) return -1;
  return keyA > keyB ? 1 : 0;
}

export async function collectRawSnapshot(
  clientManager,
  { from, to },
  { now = new Date(), timezone = "UTC", maxRows = 1000, budgetMs = TOOL_BUDGET_MS } = {}
) {
  const range = parseRange(from, to);
  const today = todayIn(now, timezone);
  const series = [];
  const notes = [];
  const evidence = [];
  const failed = [];
  const granular = [];
  let periodFrom = range.fromDay;
  let periodTo = range.toDay;
  let planned = false;
  const deadline = Date.now() + budgetMs;
  for (const { key, config } of metricOrgs(clientManager)) {
    let unreachable = false;
    let exhausted = false;
    let notQueried = 0;
    let budgetSkipped = 0;
    for (const metric of config.metrics) {
      const label = `${key}/${metricKey(metric)}`;
      const plan = metricPlan(metric, range, today);
      if (!planned || plan.fromDay < periodFrom) periodFrom = plan.fromDay;
      if (!planned || plan.toDay > periodTo) periodTo = plan.toDay;
      planned = true;
      const windows = plan.toDay < plan.fromDay ? [] : buildWindows(plan.fromDay, plan.toDay, metric.granularity);
      const view = { windows, today, withheld: plan.withheld };
      const queried = windows.filter((window) => window.to <= plan.queryTo);
      if (windows.some((window) => window.key === plan.withheld)) notes.push(`${metricKey(metric)}: ${WITHHELD_NOTE}`);
      if (queried.length === 0) {
        if (windows.length === 0) notes.push(`${metricKey(metric)}: no closed day in the period`);
        series.push(failedSeries(metric, view));
        continue;
      }
      try {
        const queryRange = { fromDay: plan.fromDay, toDay: queried[queried.length - 1].to };
        const pipeline = buildMetricPipeline(metric, queryRange, timezone, maxRows);
        guard(config, metric, pipeline);
        if (unreachable) {
          notQueried += 1;
          failed.push(label);
          series.push(failedSeries(metric, view));
          continue;
        }
        const remaining = deadline - Date.now();
        if (exhausted || remaining <= 0) {
          exhausted = true;
          budgetSkipped += 1;
          failed.push(label);
          series.push(failedSeries(metric, view));
          continue;
        }
        const maxTimeMS = Math.min(MAX_QUERY_TIME_MS, Math.max(MIN_QUERY_MS, remaining));
        const documents = await clientManager.guarded(key, () => runAggregate(clientManager, key, metric, pipeline, maxTimeMS), remaining);
        const rows = readRows(metric, documents, queried, maxRows, notes);
        if (tooGranular(metric, rows)) {
          notes.push(
            `${label}: ${granularNote(metric)} in the window, maxDistinct is ${metric.maxDistinct}); no dimension values emitted`
          );
          granular.push(label);
          series.push(failedSeries(metric, view));
          continue;
        }
        const zeroKeys = metric.emptyAsZero ? new Set(queried.map((window) => window.key)) : null;
        const built = seriesFor(metric, rows, { ...view, zeroKeys });
        series.push(...built.series);
        if (hasUnpublishedPoint(built.series, queried)) notes.push(`${metricKey(metric)}: ${NO_DATA_NOTE}`);
        for (const row of built.emitted) {
          evidence.push([key, metric.name, metric.project ?? null, metric.unit, row.tuple, row.period, row.value]);
        }
      } catch (error) {
        notes.push(`${label}: ${describeError(error)}`);
        failed.push(label);
        series.push(failedSeries(metric, view));
        if (isBudgetTimeout(error)) {
          exhausted = true;
        } else if (isConnectionError(error)) {
          unreachable = true;
          clientManager.reset(key);
        }
      }
    }
    if (notQueried > 0) notes.push(`${key}: ${UNREACHABLE_NOTE} (${notQueried} not queried)`);
    if (budgetSkipped > 0) notes.push(`${key}: ${BUDGET_NOTE} (${budgetSkipped} not queried)`);
  }
  const period = { from: periodFrom, to: periodTo < periodFrom ? periodFrom : periodTo };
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
        period,
        rows: evidence,
        failed: failed.sort(),
        granular: granular.sort(),
      })
    )
    .digest("hex");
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
