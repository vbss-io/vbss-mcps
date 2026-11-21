import { addDays, errorClass, maxDay, minDay, round, sanitizeLabel } from "./util.js";

export const CHARGES_PATH = "/v1/billing/charges";
export const MAX_CHARGE_DAYS = 365;
export const TOP_DIMENSIONS = 8;

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function chargesWindow(range, today) {
  const toExclusive = addDays(minDay(range.to, today), 1);
  const from = maxDay(range.from, addDays(toExclusive, -MAX_CHARGE_DAYS));
  return { from, toExclusive, lastDay: addDays(toExclusive, -1) };
}

export async function fetchCharges(client, from, toExclusive) {
  return client.get(CHARGES_PATH, { from: `${from}T00:00:00.000Z`, to: `${toExclusive}T00:00:00.000Z` }, { format: "jsonl" });
}

export async function probeBilling(client, today) {
  try {
    const result = await fetchCharges(client, addDays(today, -1), addDays(today, 1));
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
  if (typeof tags?.ProjectId === "string" && index.byId.has(tags.ProjectId)) return index.byId.get(tags.ProjectId);
  if (typeof tags?.ProjectName === "string") return index.byName.get(tags.ProjectName) ?? null;
  return null;
}

function bump(map, key, billed, effective) {
  const entry = map.get(key) ?? { billed: 0, effective: 0 };
  entry.billed += billed;
  entry.effective += effective;
  map.set(key, entry);
}

function dayOf(row) {
  const start = row?.ChargePeriodStart;
  return typeof start === "string" && /^\d{4}-\d{2}-\d{2}/.test(start) ? start.slice(0, 10) : null;
}

export function aggregateCharges(rows, resolved, window) {
  const index = projectIndex(resolved);
  const perProject = new Map();
  const stats = { rows: 0, invalid: 0, untagged: 0, untaggedCost: 0, otherProjects: 0 };
  for (const row of rows) {
    const day = dayOf(row);
    const billed = numberOrNull(row?.BilledCost);
    const effective = numberOrNull(row?.EffectiveCost);
    if (day === null || billed === null || effective === null) {
      stats.invalid += 1;
      continue;
    }
    if (day < window.from || day > window.lastDay) continue;
    stats.rows += 1;
    const tagged = typeof row.Tags?.ProjectId === "string" || typeof row.Tags?.ProjectName === "string";
    const entry = matchEntry(index, row.Tags);
    if (entry === null) {
      if (tagged) stats.otherProjects += 1;
      else {
        stats.untagged += 1;
        stats.untaggedCost += effective;
      }
      continue;
    }
    const month = day.slice(0, 7);
    const state = perProject.get(entry.key) ?? { total: new Map(), services: new Map(), skus: new Map() };
    bump(state.total, month, billed, effective);
    const service = sanitizeLabel(row.ServiceName);
    if (service !== null) {
      const byMonth = state.services.get(service) ?? new Map();
      bump(byMonth, month, billed, effective);
      state.services.set(service, byMonth);
    }
    const sku = sanitizeLabel(row.SkuId);
    if (sku !== null) {
      const byMonth = state.skus.get(sku) ?? new Map();
      bump(byMonth, month, billed, effective);
      state.skus.set(sku, byMonth);
    }
    perProject.set(entry.key, state);
  }
  return { perProject, stats };
}

function monthPoint(window, billingWindow, today, byMonth, field, truncated) {
  const base = { from: window.from, to: window.to };
  if (window.to < billingWindow.from || window.from > billingWindow.lastDay) return { ...base, value: null, completeness: "unknown" };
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

export function buildBillingSeries(entry, state, windows, billingWindow, today, truncated = false) {
  const dimensions = { project: entry.project, vercelProject: entry.key };
  const total = (metric, field) => ({
    metric,
    unit: "USD",
    dimensions,
    points: windows.map((window) => monthPoint(window, billingWindow, today, state?.total, field, truncated)),
  });
  const series = [total("cost_billed", "billed"), total("cost_effective", "effective")];
  const dimensional = (metric, map, name) =>
    topKeys(map ?? new Map(), TOP_DIMENSIONS).map((key) => ({
      metric,
      unit: "USD",
      dimensions: { ...dimensions, [name]: key },
      points: windows.map((window) => monthPoint(window, billingWindow, today, map.get(key), "effective", truncated)),
    }));
  series.push(...dimensional("cost_effective_by_service", state?.services, "service"));
  series.push(...dimensional("cost_effective_by_sku", state?.skus, "sku"));
  return series;
}

function unknownSeriesFor(resolved, windows) {
  return resolved.flatMap((item) => unknownBillingSeries(item.entry, windows));
}

export async function collectBillingSeries({ client, resolved, range, windows, today, notes }) {
  if (resolved.length === 0) return [];
  const billingWindow = chargesWindow(range, today);
  let result;
  try {
    result = await fetchCharges(client, billingWindow.from, billingWindow.toExclusive);
  } catch (error) {
    notes.push(`billing unavailable: ${errorClass(error, "billing")}`);
    return unknownSeriesFor(resolved, windows);
  }
  if (result.rows.length === 0) {
    notes.push("billing: no charge rows returned, the plan may have no billing data");
    return unknownSeriesFor(resolved, windows);
  }
  if (result.truncated) notes.push("billing: charge rows truncated at the row cap, costs may be understated and every point is partial");
  if (billingWindow.from > range.from) notes.push(`billing: charges are limited to ${MAX_CHARGE_DAYS} days, earlier months are unknown`);
  const { perProject, stats } = aggregateCharges(result.rows, resolved, billingWindow);
  const ignored = stats.invalid + result.invalid;
  if (ignored > 0) notes.push(`billing: ${ignored} charge rows without a valid date or cost were ignored`);
  if (stats.untagged > 0) {
    notes.push(`billing: ${stats.untagged} charge rows without a project tag (USD ${round(stats.untaggedCost, 2)}) are team-level and not attributed to a project`);
  }
  const series = [];
  for (const item of resolved) {
    series.push(...buildBillingSeries(item.entry, perProject.get(item.entry.key), windows, billingWindow, today, result.truncated));
  }
  return series;
}

export async function summarizeCharges({ client, resolved, range, today }) {
  const billingWindow = chargesWindow(range, today);
  const result = await fetchCharges(client, billingWindow.from, billingWindow.toExclusive);
  const { perProject, stats } = aggregateCharges(result.rows, resolved, billingWindow);
  const projects = resolved.map((item) => {
    const state = perProject.get(item.entry.key);
    const months = [...(state?.total ?? new Map()).entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    return {
      key: item.entry.key,
      project: item.entry.project,
      months: months.map(([month, value]) => ({ month, billedUsd: round(value.billed, 6), effectiveUsd: round(value.effective, 6) })),
      topServices: topKeys(state?.services ?? new Map(), TOP_DIMENSIONS),
      topSkus: topKeys(state?.skus ?? new Map(), TOP_DIMENSIONS),
    };
  });
  return {
    from: billingWindow.from,
    to: billingWindow.lastDay,
    rows: stats.rows,
    invalidRows: stats.invalid + result.invalid,
    unattributedRows: stats.untagged,
    unattributedUsd: round(stats.untaggedCost, 2),
    truncated: result.truncated,
    projects,
  };
}
