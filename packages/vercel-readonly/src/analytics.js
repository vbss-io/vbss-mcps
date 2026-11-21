import { VercelApiError } from "./client.js";
import { addDays, addMonths, chunkRange, daysInRange, errorClass, maxDay, minDay, sanitizeLabel } from "./util.js";

export const VISITS_AGGREGATE_PATH = "/v1/query/web-analytics/visits/aggregate";
export const VISITS_COUNT_PATH = "/v1/query/web-analytics/visits/count";
export const EVENTS_AGGREGATE_PATH = "/v1/query/web-analytics/events/aggregate";
export const TOP_EVENTS = 20;
const DAILY_CHUNK_DAYS = 90;
const PLAN_WINDOW_MONTHS = { hobby: 1, pro: 12, enterprise: 24 };

export function windowMonthsFor({ override, plan }) {
  if (override !== null && override !== undefined) return { months: override, source: "env" };
  if (plan !== null && plan !== undefined && PLAN_WINDOW_MONTHS[plan] !== undefined) {
    return { months: PLAN_WINDOW_MONTHS[plan], source: "plan" };
  }
  return { months: PLAN_WINDOW_MONTHS.hobby, source: "default" };
}

export function windowStartDay(today, months) {
  return addMonths(today, -months);
}

function rowsOf(response, resource) {
  if (!Array.isArray(response?.data)) {
    throw new VercelApiError(`unrecognized response shape (${resource})`, { status: 200 });
  }
  return response.data;
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function aggregate(client, path, projectId, by, since, until, limit) {
  const response = await client.get(path, { projectId, by, since, until: addDays(until, 1), limit });
  return rowsOf(response, "web analytics");
}

export async function probeWebAnalytics(client, projectId) {
  try {
    const response = await client.get(VISITS_COUNT_PATH, { projectId });
    if (numberOrNull(response?.data?.pageviews) === null) return { available: false, reason: "unrecognized response shape (web analytics)" };
    return { available: true, reason: null };
  } catch (error) {
    return { available: false, reason: errorClass(error, "web analytics") };
  }
}

function lookup(map, key, field) {
  return map.has(key) ? map.get(key)[field] : 0;
}

function dayPoint(day, today, windowStart, map, field) {
  if (day < windowStart || day > today) return { from: day, to: day, value: null, completeness: "unknown" };
  const value = lookup(map, day, field);
  if (value === null) return { from: day, to: day, value: null, completeness: "unknown" };
  return { from: day, to: day, value, completeness: day === today ? "partial" : "complete" };
}

function buildDimensions(entry, extra = {}) {
  return { project: entry.project, vercelProject: entry.key, ...extra };
}

async function dailySeries(client, entry, projectId, range, today, windowStart) {
  const since = maxDay(range.from, windowStart);
  const until = minDay(range.to, today);
  const map = new Map();
  if (since <= until) {
    for (const chunk of chunkRange(since, until, DAILY_CHUNK_DAYS)) {
      for (const row of await aggregate(client, VISITS_AGGREGATE_PATH, projectId, "day", chunk.from, chunk.to, 100)) {
        const day = typeof row?.timestamp === "string" ? row.timestamp.slice(0, 10) : null;
        if (day !== null) map.set(day, { pageviews: numberOrNull(row.pageviews), visitors: numberOrNull(row.visitors) });
      }
    }
  }
  const days = daysInRange(range.from, range.to);
  const make = (metric, unit, field) => ({
    metric,
    unit,
    dimensions: buildDimensions(entry),
    points: days.map((day) => dayPoint(day, today, windowStart, map, field)),
  });
  return [make("page_views_daily", "pageviews", "pageviews"), make("visitors_daily", "visitors", "visitors")];
}

function monthlyPoint(window, today, windowStart, map, field) {
  const base = { from: window.from, to: window.to };
  if (window.to < windowStart || window.from > today) return { ...base, value: null, completeness: "unknown" };
  const value = lookup(map, window.key, field);
  if (value === null) return { ...base, value: null, completeness: "unknown" };
  const partial = window.from !== window.monthStart || window.to !== window.monthEnd || window.to >= today || window.from < windowStart;
  return { ...base, value, completeness: partial ? "partial" : "complete" };
}

async function monthlySeries(client, entry, projectId, range, windows, today, windowStart) {
  const since = maxDay(range.from, windowStart);
  const until = minDay(range.to, today);
  const map = new Map();
  if (since <= until) {
    for (const row of await aggregate(client, VISITS_AGGREGATE_PATH, projectId, "month", since, until, 100)) {
      const key = typeof row?.timestamp === "string" ? row.timestamp.slice(0, 7) : null;
      if (key !== null) map.set(key, { pageviews: numberOrNull(row.pageviews), visitors: numberOrNull(row.visitors) });
    }
  }
  const make = (metric, unit, field) => ({
    metric,
    unit,
    dimensions: buildDimensions(entry),
    points: windows.map((window) => monthlyPoint(window, today, windowStart, map, field)),
  });
  return [make("page_views", "pageviews", "pageviews"), make("visitors", "visitors", "visitors")];
}

function eventName(value) {
  if (typeof value !== "string" || value.includes("@") || value === "Others") return null;
  return sanitizeLabel(value);
}

async function eventSeries(client, entry, projectId, windows, today, windowStart) {
  const perWindow = [];
  for (const window of windows) {
    const since = maxDay(window.from, windowStart);
    const until = minDay(window.to, today);
    const counts = new Map();
    let saturated = false;
    if (since <= until) {
      const rows = await aggregate(client, EVENTS_AGGREGATE_PATH, projectId, "eventName", since, until, TOP_EVENTS);
      saturated = rows.length >= TOP_EVENTS;
      for (const row of rows) {
        const name = eventName(row?.eventName);
        const count = numberOrNull(row?.count);
        if (name !== null && count !== null) counts.set(name, (counts.get(name) ?? 0) + count);
      }
    }
    perWindow.push({ counts, saturated });
  }
  const totals = new Map();
  for (const { counts } of perWindow) {
    for (const [name, count] of counts) totals.set(name, (totals.get(name) ?? 0) + count);
  }
  const names = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, TOP_EVENTS)
    .map(([name]) => name);
  return names.map((name) => ({
    metric: "custom_events",
    unit: "events",
    dimensions: buildDimensions(entry, { eventName: name }),
    points: windows.map((window, index) => {
      const base = { from: window.from, to: window.to };
      if (window.to < windowStart || window.from > today) return { ...base, value: null, completeness: "unknown" };
      const partial = window.from !== window.monthStart || window.to !== window.monthEnd || window.to >= today || window.from < windowStart;
      const { counts, saturated } = perWindow[index];
      if (!counts.has(name) && saturated) return { ...base, value: null, completeness: "unknown" };
      return { ...base, value: counts.get(name) ?? 0, completeness: partial ? "partial" : "complete" };
    }),
  }));
}

export function unknownWebAnalyticsSeries(entry, range, windows) {
  const monthly = (metric, unit) => ({
    metric,
    unit,
    dimensions: buildDimensions(entry),
    points: windows.map((window) => ({ from: window.from, to: window.to, value: null, completeness: "unknown" })),
  });
  const daily = (metric, unit) => ({
    metric,
    unit,
    dimensions: buildDimensions(entry),
    points: daysInRange(range.from, range.to).map((day) => ({ from: day, to: day, value: null, completeness: "unknown" })),
  });
  return [
    monthly("page_views", "pageviews"),
    monthly("visitors", "visitors"),
    daily("page_views_daily", "pageviews"),
    daily("visitors_daily", "visitors"),
  ];
}

export async function collectWebAnalyticsSeries({ client, entry, projectId, range, windows, today, windowStart, notes }) {
  const label = `${entry.key}/${entry.project}`;
  let series = [];
  try {
    series = [
      ...(await monthlySeries(client, entry, projectId, range, windows, today, windowStart)),
      ...(await dailySeries(client, entry, projectId, range, today, windowStart)),
    ];
  } catch (error) {
    notes.push(`${label}: web analytics unavailable: ${errorClass(error, "web analytics")}`);
    return unknownWebAnalyticsSeries(entry, range, windows);
  }
  try {
    series.push(...(await eventSeries(client, entry, projectId, windows, today, windowStart)));
  } catch (error) {
    notes.push(`${label}: custom events unavailable: ${errorClass(error, "web analytics events")}`);
  }
  return series;
}

export function webAnalyticsNote(windowStart, windowInfo) {
  return `web analytics: production data, UTC days, reporting window ${windowInfo.months} month(s) (${windowInfo.source}), days before ${windowStart} are unknown`;
}
