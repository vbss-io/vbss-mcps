import { buildDistinctPipeline, buildLatestPipeline, buildNonDatePipeline, NON_DATE_LIMIT, metricKey, overriddenDimensions, overriddenMatch } from "./metrics.js";
import { isConnectionError } from "./connection-error.js";
import { addDays, parseRange, todayIn } from "./period.js";
import { readNumber } from "./safe-values.js";
import { harden } from "./harden.js";
import { collectRawSnapshot } from "./raw-snapshot.js";
import { BudgetTimeoutError, CONTRACT_VERSION, TOOL_BUDGET_MS, isBudgetTimeout, describeError, granularNote, guard, metricOrgs, runAggregate, withDeadline } from "./source-common.js";

export { CONTRACT_VERSION };

const HEALTH_MAX_TIME_MS = 15000;
const CONNECTION_SKIP = "skipped: connection failed";
const BUDGET_SKIP = "skipped: time budget exhausted";
const BUDGET_PROBLEM = "time budget exhausted";
const HEALTH_WINDOW_DAYS = 90;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const UNREADABLE_COUNT = "unrecognized response shape (health count)";
const AUTH_FAILURE_PATTERN = /authentication failed|AuthenticationFailed/i;
const TIMEOUT_PATTERN = /timed out|timeout|MaxTimeMSExpired/i;

function connectionClass(message, unreachable) {
  if (unreachable === true) return "network error";
  if (AUTH_FAILURE_PATTERN.test(message)) return "authentication failed";
  return TIMEOUT_PATTERN.test(message) ? "timeout" : "network error";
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

function bounded(clientManager, orgKey, metric, pipeline, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new BudgetTimeoutError());
  return withDeadline(runAggregate(clientManager, orgKey, metric, pipeline, HEALTH_MAX_TIME_MS), remaining);
}

async function latestMonth(clientManager, orgKey, config, metric, window, timezone, deadline) {
  const pipeline = buildLatestPipeline(metric, window, timezone);
  guard(config, metric, pipeline);
  const rows = await bounded(clientManager, orgKey, metric, pipeline, deadline);
  const iso = rows.length === 0 ? null : toIso(rows[0].value);
  return iso === null ? null : todayIn(new Date(iso), timezone).slice(0, 7);
}

async function distinctCombinations(clientManager, orgKey, config, metric, window, timezone, deadline) {
  const pipeline = buildDistinctPipeline(metric, window, timezone);
  guard(config, metric, pipeline);
  const rows = await bounded(clientManager, orgKey, metric, pipeline, deadline);
  return rows.length === 0 ? 0 : toCount(rows[0].distinct);
}

async function nonDateDocuments(clientManager, orgKey, config, metric, window, deadline) {
  const pipeline = buildNonDatePipeline(metric, window);
  guard(config, metric, pipeline);
  const rows = await bounded(clientManager, orgKey, metric, pipeline, deadline);
  return rows.length === 0 ? 0 : toCount(rows[0].nonDate);
}

function nonDateProblem(count) {
  const amount = count > NON_DATE_LIMIT ? `more than ${NON_DATE_LIMIT}` : String(count);
  return `dateField is not stored as a date in ${amount} documents; those are ignored`;
}

async function checkMetric(clientManager, orgKey, config, metric, window, timezone, deadline) {
  const prefix = `${orgKey}.${metricKey(metric)}`;
  const facts = {};
  const problems = [];
  let latest = null;
  let stop = null;
  try {
    latest = await latestMonth(clientManager, orgKey, config, metric, window, timezone, deadline);
    if (metric.dimensions.length > 0) {
      const distinct = await distinctCombinations(clientManager, orgKey, config, metric, window, timezone, deadline);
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
    const nonDate = await nonDateDocuments(clientManager, orgKey, config, metric, window, deadline);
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
    if (isBudgetTimeout(error)) {
      stop = BUDGET_SKIP;
      clientManager.reset(orgKey);
    }
    else if (isConnectionError(error)) {
      stop = CONNECTION_SKIP;
      clientManager.reset(orgKey);
    }
  }
  return { facts, problems, latest, stop };
}

export async function collectSourceHealth(clientManager, now = new Date(), timezone = "UTC", { budgetMs = TOOL_BUDGET_MS } = {}) {
  const details = {};
  const problems = [];
  const today = todayIn(now, timezone);
  const window = { fromDay: addDays(today, -HEALTH_WINDOW_DAYS), toDay: addDays(today, 1) };
  let latest = null;
  let allConnected = true;
  let authFailed = false;
  const orgs = metricOrgs(clientManager);
  const deadline = Date.now() + budgetMs;
  for (const { key, config } of orgs) {
    const remaining = deadline - Date.now();
    const status = remaining <= 0 ? { connected: false, exhausted: true } : await clientManager.testConnection(key, { timeoutMs: remaining });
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
      if (status.exhausted) {
        problems.push(`${key}: ${BUDGET_PROBLEM}`);
        for (const metric of config.metrics) {
          details[`${key}.${metricKey(metric)}.ok`] = false;
          details[`${key}.${metricKey(metric)}.error`] = BUDGET_SKIP;
        }
        continue;
      }
      const failure = connectionClass(typeof status.error === "string" ? status.error : "", status.unreachable);
      if (failure === "authentication failed") authFailed = true;
      problems.push(`${key}: connection failed (${failure})`);
      for (const metric of config.metrics) {
        details[`${key}.${metricKey(metric)}.ok`] = false;
        details[`${key}.${metricKey(metric)}.error`] = CONNECTION_SKIP;
      }
      continue;
    }
    let stopReason = null;
    for (const metric of config.metrics) {
      if (stopReason !== null) {
        details[`${key}.${metricKey(metric)}.ok`] = false;
        details[`${key}.${metricKey(metric)}.error`] = stopReason;
        continue;
      }
      const result = await checkMetric(clientManager, key, config, metric, window, timezone, deadline);
      Object.assign(details, result.facts);
      problems.push(...result.problems);
      stopReason = result.stop;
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

export async function collectSourceSnapshot(clientManager, range, options = {}) {
  parseRange(range.from, range.to);
  let raw;
  try {
    raw = await collectRawSnapshot(clientManager, range, options);
  } catch {
    throw new Error("source snapshot failed");
  }
  const labels = metricOrgs(clientManager).flatMap(({ key, config }) => config.metrics.map((metric) => `${key}/${metricKey(metric)}`));
  return harden(raw, labels);
}
