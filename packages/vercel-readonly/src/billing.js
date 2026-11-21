import { VercelApiError } from "./client.js";
import { addDays, errorClass, maxDay, minDay, round, safeName } from "./util.js";

export const CHARGES_PATH = "/v1/billing/charges";
export const MAX_CHARGE_DAYS = 365;
export const TOP_DIMENSIONS = 8;

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function shapeError() {
  return new VercelApiError("unrecognized response shape (billing)", { status: 200 });
}

export function chargesWindow(range, today) {
  const toExclusive = addDays(minDay(range.to, today), 1);
  const from = maxDay(range.from, addDays(toExclusive, -MAX_CHARGE_DAYS));
  return { from, toExclusive, lastDay: addDays(toExclusive, -1) };
}

export async function fetchCharges(client, from, toExclusive) {
  return client.get(CHARGES_PATH, { from: `${from}T00:00:00.000Z`, to: `${toExclusive}T00:00:00.000Z` }, { format: "jsonl" });
}

function dayOf(row) {
  const start = row?.ChargePeriodStart;
  return typeof start === "string" && /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(start) && !Number.isNaN(Date.parse(start)) ? start.slice(0, 10) : null;
}

function tagsOf(row) {
  const tags = row?.Tags;
  if (typeof tags !== "object" || tags === null || Array.isArray(tags)) return null;
  for (const key of ["ProjectId", "ProjectName"]) {
    if (tags[key] !== undefined && typeof tags[key] !== "string") return null;
  }
  return tags;
}

export function readCharge(row) {
  const day = dayOf(row);
  if (day === null) return { readable: false, day: null };
  const billed = numberOrNull(row.BilledCost);
  const effective = numberOrNull(row.EffectiveCost);
  const tags = tagsOf(row);
  if (billed === null || effective === null || tags === null) return { readable: false, day };
  return { readable: true, day, billed, effective, tags };
}

export function hasReadableCharge(result) {
  return result.rows.some((row) => readCharge(row).readable);
}

export async function probeBilling(client, today) {
  try {
    const result = await fetchCharges(client, addDays(today, -1), addDays(today, 1));
    if ((result.rows.length > 0 || result.invalid > 0) && !hasReadableCharge(result)) {
      return { available: false, reason: "unrecognized response shape (billing)", rows: 0 };
    }
    return { available: true, reason: null, rows: result.rows.length };
  } catch (error) {
    return { available: false, reason: errorClass(error, "billing"), rows: 0 };
  }
}

function projectIndex(resolved) {
  const byId = new Map();
  const byName = new Map();
  for (const item of resolved) {
    if (item.id) byId.set(item.id, item.entry);
    if (item.name) byName.set(item.name, item.entry);
    byName.set(item.entry.key, item.entry);
  }
  return { byId, byName };
}

function matchEntry(index, tags) {
  if (typeof tags.ProjectId === "string" && index.byId.has(tags.ProjectId)) return index.byId.get(tags.ProjectId);
  if (typeof tags.ProjectName === "string") return index.byName.get(tags.ProjectName) ?? null;
  return null;
}

function bump(map, key, billed, effective) {
  const entry = map.get(key) ?? { billed: 0, effective: 0 };
  entry.billed += billed;
  entry.effective += effective;
  map.set(key, entry);
}

function addDimension(state, field, name, month, billed, effective, stats) {
  const valid = safeName(name);
  if (valid === null) {
    stats.skippedNames += 1;
    return;
  }
  const byMonth = state[field].get(valid) ?? new Map();
  bump(byMonth, month, billed, effective);
  state[field].set(valid, byMonth);
}

export function aggregateCharges(rows, resolved, window, invalidLines = 0) {
  const index = projectIndex(resolved);
  const perProject = new Map();
  const stats = { rows: 0, undated: invalidLines, unreadableMonths: new Set(), dated: 0, untagged: 0, untaggedCost: 0, skippedNames: 0 };
  for (const row of rows) {
    const read = readCharge(row);
    if (read.day !== null && (read.day < window.from || read.day > window.lastDay)) continue;
    if (!read.readable) {
      if (read.day === null) stats.undated += 1;
      else {
        stats.dated += 1;
        stats.unreadableMonths.add(read.day.slice(0, 7));
      }
      continue;
    }
    stats.rows += 1;
    const tagged = typeof read.tags.ProjectId === "string" || typeof read.tags.ProjectName === "string";
    const entry = matchEntry(index, read.tags);
    if (entry === null) {
      if (!tagged) {
        stats.untagged += 1;
        stats.untaggedCost += read.effective;
      }
      continue;
    }
    const month = read.day.slice(0, 7);
    const state = perProject.get(entry.key) ?? { total: new Map(), services: new Map(), skus: new Map() };
    bump(state.total, month, read.billed, read.effective);
    addDimension(state, "services", row.ServiceName, month, read.billed, read.effective, stats);
    addDimension(state, "skus", row.SkuId, month, read.billed, read.effective, stats);
    perProject.set(entry.key, state);
  }
  return { perProject, stats, unreadable: stats.undated + stats.dated };
}

function periodUnknown(window, billingWindow, stats) {
  return stats.undated > 0 || stats.unreadableMonths.has(window.key) || window.to < billingWindow.from || window.from > billingWindow.lastDay;
}

function monthPoint(window, billingWindow, today, byMonth, field, truncated, stats) {
  const base = { from: window.from, to: window.to };
  if (periodUnknown(window, billingWindow, stats)) return { ...base, value: null, completeness: "unknown" };
  const value = byMonth ? (byMonth.get(window.key)?.[field] ?? 0) : 0;
  const partial = truncated || window.from !== window.monthStart || window.to !== window.monthEnd || window.to >= today || window.from < billingWindow.from;
  return { ...base, value: round(value, 6), completeness: partial ? "partial" : "complete" };
}

function topKeys(map, limit) {
  const totals = [...map.entries()].map(([key, byMonth]) => [key, [...byMonth.values()].reduce((sum, item) => sum + item.effective, 0)]);
  return totals
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, limit)
    .map(([key]) => key);
}

export function unknownBillingSeries(entry, windows) {
  const dimensions = { project: entry.project, vercelProject: entry.key };
  const make = (metric) => ({
    metric,
    unit: "USD",
    dimensions,
    points: windows.map((window) => ({ from: window.from, to: window.to, value: null, completeness: "unknown" })),
  });
  return [make("cost_billed"), make("cost_effective")];
}

export function buildBillingSeries(entry, state, windows, billingWindow, today, truncated, stats) {
  const dimensions = { project: entry.project, vercelProject: entry.key };
  const total = (metric, field) => ({
    metric,
    unit: "USD",
    dimensions,
    points: windows.map((window) => monthPoint(window, billingWindow, today, state?.total, field, truncated, stats)),
  });
  const series = [total("cost_billed", "billed"), total("cost_effective", "effective")];
  const dimensional = (metric, map, name) =>
    topKeys(map ?? new Map(), TOP_DIMENSIONS).map((key) => ({
      metric,
      unit: "USD",
      dimensions: { ...dimensions, [name]: key },
      points: windows.map((window) => monthPoint(window, billingWindow, today, map.get(key), "effective", truncated, stats)),
    }));
  series.push(...dimensional("cost_effective_by_service", state?.services, "service"));
  series.push(...dimensional("cost_effective_by_sku", state?.skus, "sku"));
  return series;
}

function unknownSeriesFor(entries, windows) {
  return entries.flatMap((entry) => unknownBillingSeries(entry, windows));
}

export async function collectBillingSeries({ client, resolved, unresolved = [], range, windows, today, notes }) {
  const missing = unknownSeriesFor(unresolved, windows);
  if (resolved.length === 0) return missing;
  const every = [...resolved.map((item) => item.entry)];
  const billingWindow = chargesWindow(range, today);
  let result;
  try {
    result = await fetchCharges(client, billingWindow.from, billingWindow.toExclusive);
  } catch (error) {
    notes.push(`billing unavailable: ${errorClass(error, "billing")}`);
    return [...unknownSeriesFor(every, windows), ...missing];
  }
  if (result.rows.length === 0 && result.invalid === 0) {
    notes.push("billing: no charge rows returned, the plan may have no billing data");
    return [...unknownSeriesFor(every, windows), ...missing];
  }
  if (!hasReadableCharge(result)) {
    notes.push(`billing unavailable: ${errorClass(shapeError(), "billing")}`);
    return [...unknownSeriesFor(every, windows), ...missing];
  }
  if (result.truncated) notes.push("billing: charge rows truncated at the row cap, costs may be understated and every point is partial");
  if (billingWindow.from > range.from) notes.push(`billing: charges are limited to ${MAX_CHARGE_DAYS} days, earlier months are unknown`);
  const { perProject, stats, unreadable } = aggregateCharges(result.rows, resolved, billingWindow, result.invalid);
  if (unreadable > 0) notes.push(`billing: ${unreadable} unreadable charge rows (date, cost or tags not recognized), the affected periods are unknown`);
  if (stats.skippedNames > 0) notes.push(`billing: ${stats.skippedNames} service or SKU names skipped (not valid names)`);
  if (stats.untagged > 0) {
    notes.push(`billing: ${stats.untagged} charge rows without a project tag (USD ${round(stats.untaggedCost, 2)}) are team-level and not attributed to a project`);
  }
  const series = [];
  for (const item of resolved) {
    series.push(...buildBillingSeries(item.entry, perProject.get(item.entry.key), windows, billingWindow, today, result.truncated, stats));
  }
  return [...series, ...missing];
}

export async function summarizeCharges({ client, resolved, range, today }) {
  const billingWindow = chargesWindow(range, today);
  const result = await fetchCharges(client, billingWindow.from, billingWindow.toExclusive);
  if ((result.rows.length > 0 || result.invalid > 0) && !hasReadableCharge(result)) throw shapeError();
  const { perProject, stats, unreadable } = aggregateCharges(result.rows, resolved, billingWindow, result.invalid);
  const projects = resolved.map((item) => {
    const state = perProject.get(item.entry.key);
    const months = new Set([...(state?.total ?? new Map()).keys(), ...stats.unreadableMonths]);
    return {
      key: item.entry.key,
      project: item.entry.project,
      months: [...months].sort().map((month) => {
        const value = state?.total.get(month);
        const unknown = stats.undated > 0 || stats.unreadableMonths.has(month);
        return {
          month,
          billedUsd: unknown ? null : round(value?.billed ?? 0, 6),
          effectiveUsd: unknown ? null : round(value?.effective ?? 0, 6),
        };
      }),
      topServices: topKeys(state?.services ?? new Map(), TOP_DIMENSIONS),
      topSkus: topKeys(state?.skus ?? new Map(), TOP_DIMENSIONS),
    };
  });
  return {
    from: billingWindow.from,
    to: billingWindow.lastDay,
    rows: stats.rows,
    unreadableRows: unreadable,
    skippedNames: stats.skippedNames,
    unattributedRows: stats.untagged,
    unattributedUsd: round(stats.untaggedCost, 2),
    truncated: result.truncated,
    projects,
  };
}
