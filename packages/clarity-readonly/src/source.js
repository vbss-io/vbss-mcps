import { createHash } from "node:crypto";
import { TOTAL_METRICS } from "./clarity.js";
import { daysBetween, parseRange } from "./util.js";

export const CONTRACT_VERSION = 1;

export const WINDOW_NOTE =
  "each daily point is the Clarity last-24h window captured at collection time and stored under the previous local day; the window never matches a calendar day, so every point is partial; history starts on the first collection day, earlier days are unknown";

function collectionProblem(entry, result) {
  const label = `${entry.key}/${entry.project}`;
  if (result.status === "failed") return `${label}: collection failed: ${result.error}`;
  if (result.status === "backoff") return `${label}: collection is failing, ${result.reason}`;
  if (result.status === "budget_exhausted") return `${label}: daily request budget exhausted before today's collection`;
  return null;
}

export async function collectSourceHealth({ service, config }, now = new Date()) {
  const details = {
    projectCount: config.projects.length,
    timezone: config.timezone,
    dailyBudget: config.dailyBudget,
  };
  const problems = [];
  let rejected = false;
  let unverified = false;
  let latestDataAt = null;
  let coverageFrom = null;
  let coverageTo = null;
  for (const entry of config.projects) {
    const prefix = `project.${entry.key}`;
    if (!entry.token) {
      unverified = true;
      details[`${prefix}.tokenVerified`] = false;
      details[`${prefix}.collection`] = "skipped";
      problems.push(`${entry.key}/${entry.project}: token missing`);
      continue;
    }
    const result = await service.collectDaily(entry);
    const status = await service.status(entry);
    details[`${prefix}.requestsToday`] = status.requestsToday;
    details[`${prefix}.budgetLeft`] = status.budgetLeft;
    details[`${prefix}.lastCollectedDay`] = status.lastCollectedDay;
    details[`${prefix}.historyDays`] = status.historyDays;
    details[`${prefix}.tokenVerified`] = status.tokenVerified;
    details[`${prefix}.collection`] = result.status;
    if (status.lastError !== null) details[`${prefix}.lastError`] = status.lastError;
    const problem = collectionProblem(entry, result);
    if (problem !== null) problems.push(problem);
    if (!status.tokenVerified) unverified = true;
    if (status.tokenRejected) {
      rejected = true;
      if (problem === null) problems.push(`${entry.key}/${entry.project}: token rejected: ${status.lastError}`);
    }
    if (status.latestCollectedAt !== null && (latestDataAt === null || status.latestCollectedAt > latestDataAt)) {
      latestDataAt = status.latestCollectedAt;
    }
    if (status.firstHistoryDay !== null && (coverageFrom === null || status.firstHistoryDay < coverageFrom)) {
      coverageFrom = status.firstHistoryDay;
    }
    if (status.lastHistoryDay !== null && (coverageTo === null || status.lastHistoryDay > coverageTo)) {
      coverageTo = status.lastHistoryDay;
    }
  }
  return {
    contractVersion: CONTRACT_VERSION,
    ok: problems.length === 0,
    checkedAt: now.toISOString(),
    credential: { state: rejected ? "expired" : unverified ? "unknown" : "valid", expiresAt: null },
    coverage: { from: coverageFrom, to: coverageTo },
    latestDataAt,
    details,
    problems,
  };
}

function pointFor(day, value) {
  if (value === null || value === undefined) return { from: day, to: day, value: null, completeness: "unknown" };
  return { from: day, to: day, value, completeness: "partial" };
}

function projectSeries(entry, days, history) {
  const base = { project: entry.project, clarityProject: entry.key };
  const series = TOTAL_METRICS.map(({ metric, unit }) => ({
    metric,
    unit,
    dimensions: { ...base },
    points: days.map((day) => pointFor(day, history[day]?.totals?.[metric])),
  }));
  const devices = new Set();
  for (const day of days) {
    for (const device of Object.keys(history[day]?.devices ?? {})) devices.add(device);
  }
  for (const device of [...devices].sort()) {
    series.push({
      metric: "sessions",
      unit: "sessions",
      dimensions: { ...base, device },
      points: days.map((day) => {
        const entryDevices = history[day]?.devices;
        return pointFor(day, entryDevices ? (device in entryDevices ? entryDevices[device] : 0) : null);
      }),
    });
  }
  return series;
}

function seriesKey(series) {
  const { project, clarityProject, device = "" } = series.dimensions;
  return `${project}|${clarityProject}|${series.metric}|${device}`;
}

export async function collectSourceSnapshot({ service, config }, { from, to }, now = new Date()) {
  const range = parseRange(from, to);
  const days = daysBetween(range.from, range.to);
  const series = [];
  const notes = [];
  for (const entry of config.projects) {
    const label = `${entry.key}/${entry.project}`;
    const result = await service.collectDaily(entry);
    const problem = collectionProblem(entry, result);
    if (problem !== null) notes.push(problem);
    if (result.note) notes.push(`${label}: ${result.note}`);
    const history = await service.history(entry, range);
    if (!days.some((day) => history[day])) {
      notes.push(`${label}: no stored history in the requested range, reported as unknown`);
    }
    series.push(...projectSeries(entry, days, history));
  }
  notes.push(WINDOW_NOTE);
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
    range: { from: range.from, to: range.to },
    generatedAt: now.toISOString(),
    series,
    rawRef: null,
    notes,
  };
}
