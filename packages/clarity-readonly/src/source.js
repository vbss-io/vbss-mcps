import { createHash } from "node:crypto";
import { TOTAL_METRICS } from "./clarity.js";
import { DEVICE_VALUES } from "./breakdowns.js";
import { addDays, daysBetween, parseRange, zonedMidnight } from "./util.js";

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

const unknownPoint = (day) => ({ from: day, to: day, value: null, completeness: "unknown" });

function pointFor(day, value) {
  return value === null ? unknownPoint(day) : { from: day, to: day, value, completeness: "partial" };
}

export function finalizeSeries(series) {
  let repaired = 0;
  const output = [];
  for (const item of series) {
    const deviceOk = item.dimensions.device === undefined || DEVICE_VALUES.has(item.dimensions.device);
    const dimensionsOk = Object.values(item.dimensions).every((value) => typeof value === "string") && deviceOk;
    if (!dimensionsOk) {
      repaired += item.points.length;
      continue;
    }
    const points = item.points.map((point) => {
      const valid = typeof point.value === "number" && Number.isFinite(point.value) && point.value >= 0;
      const consistent = valid ? point.completeness === "partial" : point.value === null && point.completeness === "unknown";
      if (consistent) return point;
      repaired += 1;
      return valid ? pointFor(point.from, point.value) : unknownPoint(point.from);
    });
    output.push({ ...item, points });
  }
  return { series: output, repaired };
}

function projectSeries(entry, days, history) {
  const base = { project: entry.project, clarityProject: entry.key };
  const series = TOTAL_METRICS.map(({ metric, unit }) => ({
    metric,
    unit,
    dimensions: { ...base },
    points: days.map((day) => pointFor(day, history[day] ? history[day].totals[metric] : null)),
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
        const entryDevices = history[day]?.devices ?? null;
        if (entryDevices === null) return pointFor(day, null);
        return pointFor(day, Object.hasOwn(entryDevices, device) ? entryDevices[device] : 0);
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
  let series = [];
  const notes = [];
  for (const entry of config.projects) {
    const label = `${entry.key}/${entry.project}`;
    const result = await service.collectDaily(entry);
    const problem = collectionProblem(entry, result);
    if (problem !== null) notes.push(problem);
    if (result.note) notes.push(`${label}: ${result.note}`);
    const { entries: history, invalid, remapped } = await service.history(entry, range);
    const stored = days.map((day) => history[day]).filter(Boolean);
    const sum = (pick) => stored.reduce((total, item) => total + (item.dropped ? pick(item.dropped) : 0), 0);
    const rejected = sum((dropped) => dropped.blocks + dropped.rows + dropped.fields);
    if (rejected > 0) {
      notes.push(`${label}: ${rejected} payload item(s) (blocks, rows or fields) failed validation during collection and were dropped or reported as unknown`);
    }
    for (const name of new Set(stored.flatMap((item) => item.unrecognizedBlocks))) {
      notes.push(`${label}: block ${name} has no recognized fields`);
    }
    const deviceLabels = sum((dropped) => dropped.deviceLabels) + remapped;
    if (deviceLabels > 0) notes.push(`${label}: ${deviceLabels} device label(s) not recognized`);
    if (invalid > 0) {
      notes.push(`${label}: ${invalid} stored history entr${invalid === 1 ? "y or field" : "ies or fields"} failed validation, reported as unknown`);
    }
    if (!days.some((day) => history[day])) {
      notes.push(`${label}: no stored history in the requested range, reported as unknown`);
    }
    series.push(...projectSeries(entry, days, history));
  }
  const finalized = finalizeSeries(series);
  if (finalized.repaired > 0) notes.push(`${finalized.repaired} point(s) failed the final check and were reported as unknown`);
  notes.push(WINDOW_NOTE);
  series = finalized.series;
  series.sort((a, b) => {
    const keyA = seriesKey(a);
    const keyB = seriesKey(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  const period = {
    from: new Date(zonedMidnight(range.from, config.timezone)).toISOString(),
    to: new Date(zonedMidnight(addDays(range.to, 1), config.timezone)).toISOString(),
  };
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
