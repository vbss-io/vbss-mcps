import { createHash } from "node:crypto";
import { MAX_MAGNITUDE, safeDimensionText } from "./safe-values.js";

export const REDACTED = "(redacted)";

const FIXED_VALUES = new Set(["(other)", "(other: value)", "unknown", "*"]);
const COMPLETENESS_RANK = { complete: 0, partial: 1, unknown: 2 };
const RESERVED_DIMENSION = "project";

function isAllowed(key, value) {
  if (key === RESERVED_DIMENSION) return true;
  return typeof value === "string" && (FIXED_VALUES.has(value) || safeDimensionText(value) === value);
}

function relabel(dimensions) {
  const next = {};
  let changed = false;
  for (const [key, value] of Object.entries(dimensions)) {
    const allowed = isAllowed(key, value);
    next[key] = allowed ? value : REDACTED;
    if (!allowed) changed = true;
  }
  return { dimensions: next, changed };
}

function identityOf(series) {
  return `${series.metric}|${series.unit}|${JSON.stringify(series.dimensions)}`;
}

function worst(points) {
  return points.reduce((level, point) => (COMPLETENESS_RANK[point.completeness] > COMPLETENESS_RANK[level] ? point.completeness : level), "complete");
}

function inRange(value) {
  return Number.isFinite(value) && Math.abs(value) <= MAX_MAGNITUDE;
}

function mergePoint(points) {
  const [first] = points;
  const completeness = worst(points);
  if (!points.every((point) => typeof point.value === "number")) {
    return { from: first.from, to: first.to, value: null, completeness: completeness === "complete" ? "unknown" : completeness };
  }
  const total = points.reduce((sum, point) => sum + point.value, 0);
  if (!inRange(total)) return { from: first.from, to: first.to, value: null, completeness: "unknown" };
  return { from: first.from, to: first.to, value: total, completeness };
}

function mergeGroup(group) {
  const [first] = group;
  const length = Math.min(...group.map((series) => series.points.length));
  const points = [];
  for (let index = 0; index < length; index += 1) points.push(mergePoint(group.map((series) => series.points[index])));
  return { metric: first.metric, unit: first.unit, dimensions: first.dimensions, points };
}

function compareSeries(a, b) {
  const keyA = `${a.metric}|${JSON.stringify(a.dimensions)}`;
  const keyB = `${b.metric}|${JSON.stringify(b.dimensions)}`;
  if (keyA < keyB) return -1;
  return keyA > keyB ? 1 : 0;
}

function revisionOf(period, series, labels) {
  const rows = [];
  const empty = [];
  for (const item of series) {
    const published = item.points.filter((point) => point.value !== null);
    if (published.length === 0) empty.push([item.metric, item.unit, item.dimensions]);
    for (const point of published) rows.push([item.metric, item.unit, item.dimensions, point.from, point.to, point.value]);
  }
  const order = (a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0);
  return createHash("sha256")
    .update(JSON.stringify({ period, rows: rows.sort(order), empty: empty.sort(order), metrics: [...labels].sort() }))
    .digest("hex");
}

export function harden(raw, labels = []) {
  const groups = new Map();
  let relabelled = 0;
  for (const item of raw.series) {
    const next = relabel(item.dimensions);
    if (next.changed) relabelled += 1;
    const series = { ...item, dimensions: next.dimensions };
    const id = identityOf(series);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(series);
  }
  const series = [...groups.values()].map(mergeGroup).sort(compareSeries);
  const notes = [...raw.notes];
  if (relabelled > 0) {
    notes.push(`${relabelled} series had dimension values outside the allowed shape; they were relabelled ${REDACTED}`);
  }
  return {
    contractVersion: raw.contractVersion,
    revision: revisionOf(raw.period, series, labels),
    period: raw.period,
    generatedAt: raw.generatedAt,
    series,
    rawRef: raw.rawRef,
    notes,
  };
}
