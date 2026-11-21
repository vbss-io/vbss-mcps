import { createHash } from "node:crypto";
import {
  buildDistinctPipeline,
  buildLatestPipeline,
  buildMetricPipeline,
  buildNonDatePipeline,
  guardMetric,
  NON_DATE_LIMIT,
  metricKey,
  overriddenDimensions,
  overriddenMatch,
} from "./metrics.js";
import { addDays, buildWindows, isPartial, monthEnd, monthStart, parseRange, todayIn } from "./period.js";
import { inRange, readNumber, safeDimensionText } from "./safe-values.js";

export const CONTRACT_VERSION = 1;

const MAX_TIME_MS = 60000;
const HEALTH_MAX_TIME_MS = 15000;
const HEALTH_WINDOW_DAYS = 90;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const MAX_ERROR_CODE = 99999;
const OTHER_GROUP = "(other)";
const REDACTED = "(redacted)";
const REAL_OTHER = "(other: value)";
const WITHHELD_NOTE = "current month withheld until it closes";
const PERIOD_SHAPE = /^\d{4}-\d{2}(?:-\d{2})?$/;
const UNREADABLE_COUNT = "unrecognized response shape (health count)";
const NO_DATA_NOTE = "no publishable data for this period";
const AUTH_FAILURE_PATTERN = /authentication failed|AuthenticationFailed/i;
const TIMEOUT_PATTERN = /timed out|timeout|MaxTimeMSExpired/i;
const ERROR_CLASSES = [
  [(view) => view.code === 50 || TIMEOUT_PATTERN.test(`${view.codeName} ${view.name}`), "timeout"],
  [(view) => view.code === 13 || view.codeName === "Unauthorized", "not authorized"],
  [(view) => view.code === 18 || view.codeName === "AuthenticationFailed", "authentication failed"],
  [(view) => view.code === 241 || view.codeName === "ConversionFailure", "conversion failed"],
  [(view) => /Network|ServerSelection/.test(view.name), "connection failed"],
];
const NAME_SHAPE = /^[A-Za-z]{1,40}$/;
const GENERIC_FAILURE = "aggregation failed";

class GuardError extends Error {}

function guard(config, metric, pipeline) {
  try {
    guardMetric(config, metric, pipeline);
  } catch (error) {
    throw new GuardError(error.message);
  }
}

function readProperty(error, name) {
  try {
    return error[name];
  } catch {
    return undefined;
  }
}

function errorView(error) {
  const code = readProperty(error, "code");
  const codeName = readProperty(error, "codeName");
  const name = readProperty(error, "name");
  return {
    code: Number.isInteger(code) && code >= 0 && code <= MAX_ERROR_CODE ? code : null,
    codeName: typeof codeName === "string" && NAME_SHAPE.test(codeName) ? codeName : "",
    name: typeof name === "string" && NAME_SHAPE.test(name) ? name : "",
  };
}

function describeError(error) {
  try {
    if (error instanceof GuardError) return error.message;
    if (typeof error !== "object" || error === null) return GENERIC_FAILURE;
    const view = errorView(error);
    const matched = ERROR_CLASSES.find(([matches]) => matches(view));
    if (matched) return matched[1];
    return view.code === null ? GENERIC_FAILURE : `${GENERIC_FAILURE} (code ${view.code})`;
  } catch {
    return GENERIC_FAILURE;
  }
}

function connectionClass(message) {
  if (AUTH_FAILURE_PATTERN.test(message)) return "authentication failed";
  return TIMEOUT_PATTERN.test(message) ? "timeout" : "network error";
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
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
  const year = value.getUTCFullYear();
  return year >= MIN_YEAR && year <= MAX_YEAR ? value.toISOString() : null;
}

function toCount(value) {
  const number = readNumber(value);
  return Number.isInteger(number) && number >= 0 ? number : null;
}

async function latestMonth(clientManager, orgKey, config, metric, window, timezone) {
  const pipeline = buildLatestPipeline(metric, window, timezone);
  guard(config, metric, pipeline);
  const rows = await runAggregate(clientManager, orgKey, metric, pipeline, HEALTH_MAX_TIME_MS);
  const iso = rows.length === 0 ? null : toIso(rows[0].value);
  return iso === null ? null : todayIn(new Date(iso), timezone).slice(0, 7);
}

async function distinctCombinations(clientManager, orgKey, config, metric, window, timezone) {
  const pipeline = buildDistinctPipeline(metric, window, timezone);
  guard(config, metric, pipeline);
  const rows = await runAggregate(clientManager, orgKey, metric, pipeline, HEALTH_MAX_TIME_MS);
  return rows.length === 0 ? 0 : toCount(rows[0].distinct);
}

async function nonDateDocuments(clientManager, orgKey, config, metric, window) {
  const pipeline = buildNonDatePipeline(metric, window);
  guard(config, metric, pipeline);
  const rows = await runAggregate(clientManager, orgKey, metric, pipeline, HEALTH_MAX_TIME_MS);
  return rows.length === 0 ? 0 : toCount(rows[0].nonDate);
}

function nonDateProblem(count) {
  const amount = count > NON_DATE_LIMIT ? `more than ${NON_DATE_LIMIT}` : String(count);
  return `dateField is not stored as a date in ${amount} documents; those are ignored`;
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
    latest = await latestMonth(clientManager, orgKey, config, metric, window, timezone);
    if (metric.dimensions.length > 0) {
      const distinct = await distinctCombinations(clientManager, orgKey, config, metric, window, timezone);
      if (distinct === null) {
        facts[`${prefix}.dimensionsOk`] = null;
        problems.push(`${orgKey}/${metricKey(metric)}: ${UNREADABLE_COUNT}`);
      } else {
        facts[`${prefix}.dimensionsOk`] = distinct <= metric.maxDistinct;
        if (distinct > metric.maxDistinct) {
          problems.push(
            `${orgKey}/${metricKey(metric)}: ${granularNote(metric)} in the last ${HEALTH_WINDOW_DAYS} days, maxDistinct is ${metric.maxDistinct})`
          );
        }
      }
    }
    const nonDate = await nonDateDocuments(clientManager, orgKey, config, metric, window);
    if (nonDate === null) {
      facts[`${prefix}.nonDateDocuments`] = null;
      problems.push(`${orgKey}/${metricKey(metric)}: ${UNREADABLE_COUNT}`);
    } else {
      facts[`${prefix}.nonDateDocuments`] = Math.min(nonDate, NON_DATE_LIMIT + 1);
      if (nonDate > 0) problems.push(`${orgKey}/${metricKey(metric)}: ${nonDateProblem(nonDate)}`);
    }
    facts[`${prefix}.ok`] = true;
    facts[`${prefix}.earliestDataAt`] = null;
    facts[`${prefix}.latestDataAt`] = latest;
  } catch (error) {
    facts[`${prefix}.ok`] = false;
    facts[`${prefix}.error`] = describeError(error);
    problems.push(`${orgKey}/${metricKey(metric)}: ${describeError(error)}`);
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
    details[`${key}.connected`] = status.connected === true;
    details[`${key}.metrics`] = config.metrics.length;
    details[`${key}.allowlistActive`] = Boolean(config.allowlist);
    for (const metric of config.metrics) {
      const overridden = overriddenDimensions(metric);
      if (overridden.length > 0) details[`${key}.${metricKey(metric)}.overriddenDimensions`] = overridden.join(",");
      const matchOverridden = overriddenMatch(metric);
      if (matchOverridden.length > 0) details[`${key}.${metricKey(metric)}.overriddenMatch`] = matchOverridden.join(",");
    }
    if (!config.allowlist) problems.push(`${key}: no allowlist: metrics may read any database`);
    if (status.connected !== true) {
      allConnected = false;
      const failure = connectionClass(typeof status.error === "string" ? status.error : "");
      if (failure === "authentication failed") authFailed = true;
      problems.push(`${key}: connection failed (${failure})`);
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
  const latestDay = latest === null ? null : `${latest}-01`;
  let state = "valid";
  if (authFailed) state = "expired";
  else if (!allConnected) state = "unknown";
  return {
    contractVersion: CONTRACT_VERSION,
    ok: problems.length === 0,
    checkedAt: now.toISOString(),
    credential: { state, expiresAt: null },
    coverage: { from: null, to: latestDay },
    latestDataAt: latestDay,
    details,
    problems,
  };
}

function pointsFor(windows, values, today, withheld) {
  return windows.map((window) => {
    if (window.key === withheld) return { from: window.from, to: window.to, value: null, completeness: "partial" };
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

function dimensionOf(raw) {
  if (raw === undefined || raw === null) return { label: "unknown", key: "unknown", redacted: false };
  if (raw === OTHER_GROUP) return { label: REAL_OTHER, key: REAL_OTHER, redacted: false };
  const text = safeDimensionText(raw);
  if (text !== null) return { label: text, key: text, redacted: false };
  if (typeof raw === "string" || typeof raw === "number") {
    return { label: REDACTED, key: { type: typeof raw, value: String(raw) }, redacted: true };
  }
  return { label: null, key: { other: stableForm(raw) }, redacted: false };
}

function tooGranular(metric, rows) {
  if (metric.dimensions.length === 0) return false;
  return new Set(rows.map((row) => row.key)).size > metric.maxDistinct;
}

function stableForm(item) {
  try {
    return JSON.stringify(item) ?? typeof item;
  } catch {
    return typeof item;
  }
}

function periodOf(doc) {
  return doc !== null && typeof doc === "object" ? doc._id?.period : undefined;
}

function readRows(metric, documents, windows, maxRows, notes) {
  const label = metricKey(metric);
  const known = new Set(windows.map((window) => window.key));
  let docs = documents;
  if (docs.length > maxRows) {
    const boundary = periodOf(docs[maxRows]);
    docs = docs.slice(0, maxRows);
    if (docs.length > 0 && periodOf(docs[docs.length - 1]) === boundary) {
      docs = docs.filter((doc) => periodOf(doc) !== boundary);
    }
    notes.push(`${label}: more than ${maxRows} groups returned, the result was truncated and totals may be incomplete`);
  }
  const rows = [];
  const poison = new Set();
  let unreadable = false;
  for (const doc of docs) {
    const period = periodOf(doc);
    const value = readNumber(doc?.value);
    const count = toCount(doc?.count);
    if (typeof period !== "string" || !known.has(period) || !Number.isFinite(value) || count === null) {
      unreadable = true;
      if (typeof period === "string" && known.has(period)) poison.add(period);
      else if (typeof period !== "string" || !PERIOD_SHAPE.test(period)) known.forEach((key) => poison.add(key));
      continue;
    }
    const raw = metric.dimensions.map((_, index) => doc._id[`d${index}`]);
    const dimensions = raw.map(dimensionOf);
    const tuple = dimensions.map((item) => item.label);
    const scalar = tuple.every((item) => item !== null);
    const redacted = dimensions.some((item) => item.redacted);
    const key = JSON.stringify(dimensions.map((item) => item.key));
    rows.push({ period, tuple, scalar, redacted, key, value, count });
  }
  if (unreadable) notes.push(`${label}: some groups could not be read; the affected periods are unknown`);
  return { rows, poison };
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

function settle(values, tally, poison) {
  const clean = new Map();
  for (const [period, value] of values) {
    if (poison.has(period)) continue;
    if (inRange(value)) clean.set(period, value);
    else tally.unknown += 1;
  }
  return clean;
}

function seriesFor(metric, rows, view, poison) {
  const tally = { unknown: 0, redacted: 0 };
  if (rows.length === 0) return { series: [failedSeries(metric, view)], emitted: [], tally };
  const minSize = metric.minGroupSize;
  const kept = new Map();
  const others = new Map();
  for (const group of mergeRows(rows)) {
    if (group.scalar && group.count >= minSize) {
      if (group.redacted) tally.redacted += 1;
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
  const groups = [...kept.values()].map((group) => ({ ...group, values: settle(group.values, tally, poison) }));
  if (otherValues.size > 0) {
    groups.push({ tuple: metric.dimensions.map(() => OTHER_GROUP), values: settle(otherValues, tally, poison) });
  }
  if (groups.length === 0 && metric.dimensions.length === 0) groups.push({ tuple: [], values: new Map() });
  if (groups.length === 0) return { series: [failedSeries(metric, view)], emitted: [], tally };
  const emitted = [];
  const series = groups.map((group) => {
    for (const [period, value] of group.values) emitted.push({ tuple: group.tuple, period, value });
    return {
      metric: metric.name,
      unit: metric.unit,
      dimensions: dimensionsOf(metric, group.tuple),
      points: pointsFor(view.windows, group.values, view.today, view.withheld),
    };
  });
  return { series, emitted, tally };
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
  let periodFrom = range.fromDay;
  let periodTo = range.toDay;
  let planned = false;
  for (const { key, config } of metricOrgs(clientManager)) {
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
        const documents = await runAggregate(clientManager, key, metric, pipeline);
        const { rows, poison } = readRows(metric, documents, queried, maxRows, notes);
        if (tooGranular(metric, rows)) {
          notes.push(
            `${label}: ${granularNote(metric)} in the window, maxDistinct is ${metric.maxDistinct}); no dimension values emitted`
          );
          granular.push(label);
          series.push(failedSeries(metric, view));
          continue;
        }
        const built = seriesFor(metric, rows, view, poison);
        series.push(...built.series);
        if (built.tally.redacted > 0) {
          notes.push(
            `${metricKey(metric)}: ${built.tally.redacted} groups had dimension values outside the allowed shape; they were published as ${REDACTED}`
          );
        }
        if (built.tally.unknown > 0) {
          notes.push(`${metricKey(metric)}: some totals were not finite or out of range and are unknown`);
        }
        if (hasUnpublishedPoint(built.series, queried)) notes.push(`${metricKey(metric)}: ${NO_DATA_NOTE}`);
        for (const row of built.emitted) {
          evidence.push([key, metric.name, metric.project ?? null, metric.unit, row.tuple, row.period, row.value]);
        }
      } catch (error) {
        notes.push(`${label}: ${describeError(error)}`);
        failed.push(label);
        series.push(failedSeries(metric, view));
      }
    }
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
