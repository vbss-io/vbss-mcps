import { createHash } from "node:crypto";
import { MAX_MAGNITUDE, safeDimensionText } from "./safe-values.js";

export const REDACTED = "(redacted)";

const FIXED_VALUES = new Set(["(other)", "(other: value)", "unknown", "*"]);
const COMPLETENESS_RANK = { complete: 0, partial: 1, unknown: 2 };
const RESERVED_DIMENSION = "project";
const ERROR_CLASSES = new Set(["timeout", "not authorized", "authentication failed", "conversion failed", "connection failed", "aggregation failed"]);
const CODED_FAILURE = /^aggregation failed \(code \d{1,5}\)$/;
const ALLOWLIST_REFUSAL = /^(Database|Collection|Aggregation) [^\n\r]{0,300}not allowed by [A-Za-z0-9_]{1,80}$/;
const GENERIC_FAILURE = "aggregation failed";
const GRANULAR_NOTE = /^dimension too granular \(more than \d+ distinct values of [^\n\r]+ in the window, maxDistinct is \d+\); no dimension values emitted$/;
const OUT_OF_RANGE_NOTE = "some published values were not finite or out of range and are unknown";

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
  const entries = Object.entries(series.dimensions).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([series.metric, series.unit, entries]);
}

function errorClassOf(rest) {
  return ERROR_CLASSES.has(rest) || CODED_FAILURE.test(rest) || ALLOWLIST_REFUSAL.test(rest) ? rest : GENERIC_FAILURE;
}

function sanitizeNote(note, labels) {
  if (typeof note !== "string") return GENERIC_FAILURE;
  for (const label of labels) {
    const prefix = `${label}: `;
    if (!note.startsWith(prefix)) continue;
    const rest = note.slice(prefix.length);
    return GRANULAR_NOTE.test(rest) ? note : `${prefix}${errorClassOf(rest)}`;
  }
  return note;
}

function worst(points) {
  return points.reduce((level, point) => (COMPLETENESS_RANK[point.completeness] > COMPLETENESS_RANK[level] ? point.completeness : level), "complete");
}

function inRange(value) {
  return Number.isFinite(value) && Math.abs(value) <= MAX_MAGNITUDE;
}

function mergePoint(points, tally) {
  const [first] = points;
  const completeness = worst(points);
  if (!points.every((point) => typeof point.value === "number")) {
    return { from: first.from, to: first.to, value: null, completeness: completeness === "complete" ? "unknown" : completeness };
  }
  const total = points.reduce((sum, point) => sum + point.value, 0);
  if (!inRange(total)) {
    tally.outOfRange = true;
    return { from: first.from, to: first.to, value: null, completeness: "unknown" };
  }
  return { from: first.from, to: first.to, value: total, completeness };
}

function mergeGroup(group, tally) {
  const [first] = group;
  const length = Math.min(...group.map((series) => series.points.length));
  const points = [];
  for (let index = 0; index < length; index += 1) points.push(mergePoint(group.map((series) => series.points[index]), tally));
  return { metric: first.metric, unit: first.unit, dimensions: first.dimensions, points };
}

function compareSeries(a, b) {
  const keyA = `${a.metric}|${JSON.stringify(a.dimensions)}`;
  const keyB = `${b.metric}|${JSON.stringify(b.dimensions)}`;
  if (keyA < keyB) return -1;
  return keyA > keyB ? 1 : 0;
}

function revisionOf(period, series, notes, rawNotes, labels) {
  return createHash("sha256")
    .update(JSON.stringify({ period, series, notes, rawNotes, metrics: [...labels].sort() }))
    .digest("hex");
}

export function harden(raw, labels = []) {
  const groups = new Map();
  const tally = { outOfRange: false };
  let relabelled = 0;
  for (const item of raw.series) {
    const next = relabel(item.dimensions);
    if (next.changed) relabelled += 1;
    const series = { ...item, dimensions: next.dimensions };
    const id = identityOf(series);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(series);
  }
  const series = [...groups.values()].map((group) => mergeGroup(group, tally)).sort(compareSeries);
  const ordered = [...labels].sort((a, b) => b.length - a.length);
  const notes = raw.notes.map((note) => sanitizeNote(note, ordered));
  if (relabelled > 0) {
    notes.push(`${relabelled} series had dimension values outside the allowed shape; they were relabelled ${REDACTED}`);
  }
  if (tally.outOfRange) notes.push(OUT_OF_RANGE_NOTE);
  return {
    contractVersion: raw.contractVersion,
    revision: revisionOf(raw.period, series, notes, raw.notes, labels),
    period: raw.period,
    generatedAt: raw.generatedAt,
    series,
    rawRef: raw.rawRef,
    notes,
  };
}
