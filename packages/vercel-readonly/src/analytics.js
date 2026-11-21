import { VercelApiError } from "./client.js";
import { addDays, addMonths, chunkRange, dayOfTimestamp, daysInRange, errorClass, maxDay, minDay, safeName } from "./util.js";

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

function shapeError() {
  return new VercelApiError("unrecognized response shape (web analytics)", { status: 200 });
}

function rowsOf(response) {
  if (!Array.isArray(response?.data)) throw shapeError();
  return response.data;
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function aggregate(client, path, projectId, by, since, until, limit) {
  const response = await client.get(path, { projectId, by, since, until: addDays(until, 1), limit });
  return rowsOf(response);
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

function readVisitRows(rows, keyOf) {
  const map = new Map();
  let unreadable = 0;
  for (const row of rows) {
    const key = keyOf(row?.timestamp);
    if (key === null) {
      unreadable += 1;
    } else {
      map.set(key, { pageviews: numberOrNull(row.pageviews), visitors: numberOrNull(row.visitors) });
    }
  }
  if (rows.length > 0 && map.size === 0) throw shapeError();
  return { map, unreadable };
}

const dayKey = (value) => dayOfTimestamp(value);
const monthKey = (value) => dayOfTimestamp(value)?.slice(0, 7) ?? null;

function lookup(map, key, field) {
  return map.has(key) ? map.get(key)[field] : 0;
}

function dayPoint(day, today, windowStart, map, unknownDays, field) {
  const unknown = { from: day, to: day, value: null, completeness: "unknown" };
  if (day < windowStart || day > today || unknownDays.has(day)) return unknown;
  const value = lookup(map, day, field);
  if (value === null) return unknown;
  return { from: day, to: day, value, completeness: day === today ? "partial" : "complete" };
}

function buildDimensions(entry, extra = {}) {
  return { project: entry.project, vercelProject: entry.key, ...extra };
}

async function dailySeries(client, entry, projectId, range, today, windowStart, notes) {
  const since = maxDay(range.from, windowStart);
  const until = minDay(range.to, today);
  const map = new Map();
  const unknownDays = new Set();
  let unreadable = 0;
  if (since <= until) {
    for (const chunk of chunkRange(since, until, DAILY_CHUNK_DAYS)) {
      const read = readVisitRows(await aggregate(client, VISITS_AGGREGATE_PATH, projectId, "day", chunk.from, chunk.to, 100), dayKey);
      for (const [day, value] of read.map) map.set(day, value);
      if (read.unreadable > 0) {
        unreadable += read.unreadable;
        for (const day of daysInRange(chunk.from, chunk.to)) unknownDays.add(day);
      }
    }
  }
  if (unreadable > 0) notes.push(`${entry.key}/${entry.project}: ${unreadable} daily web analytics rows without a readable date, the affected days are unknown`);
  const days = daysInRange(range.from, range.to);
  const make = (metric, unit, field) => ({
    metric,
    unit,
    dimensions: buildDimensions(entry),
    points: days.map((day) => dayPoint(day, today, windowStart, map, unknownDays, field)),
  });
  return [make("page_views_daily", "pageviews", "pageviews"), make("visitors_daily", "visitors", "visitors")];
}

function windowPartial(window, today, windowStart) {
  return window.from !== window.monthStart || window.to !== window.monthEnd || window.to >= today || window.from < windowStart;
}

function monthlyPoint(window, today, windowStart, map, monthsUnknown, field) {
  const base = { from: window.from, to: window.to };
  if (window.to < windowStart || window.from > today || monthsUnknown) return { ...base, value: null, completeness: "unknown" };
  const value = lookup(map, window.key, field);
  if (value === null) return { ...base, value: null, completeness: "unknown" };
  return { ...base, value, completeness: windowPartial(window, today, windowStart) ? "partial" : "complete" };
}

async function monthlySeries(client, entry, projectId, range, windows, today, windowStart, notes) {
  const since = maxDay(range.from, windowStart);
  const until = minDay(range.to, today);
  let map = new Map();
  let unreadable = 0;
  if (since <= until) {
    const read = readVisitRows(await aggregate(client, VISITS_AGGREGATE_PATH, projectId, "month", since, until, 100), monthKey);
    map = read.map;
    unreadable = read.unreadable;
  }
  if (unreadable > 0) notes.push(`${entry.key}/${entry.project}: ${unreadable} monthly web analytics rows without a readable date, every month is unknown`);
  const make = (metric, unit, field) => ({
    metric,
    unit,
    dimensions: buildDimensions(entry),
    points: windows.map((window) => monthlyPoint(window, today, windowStart, map, unreadable > 0, field)),
  });
  return [make("page_views", "pageviews", "pageviews"), make("visitors", "visitors", "visitors")];
}

function readEventRows(rows) {
  const counts = new Map();
  let skipped = 0;
  let unreadable = 0;
  let others = false;
  for (const row of rows) {
    const count = numberOrNull(row?.count);
    if (typeof row?.eventName !== "string" || count === null) {
      unreadable += 1;
    } else if (row.eventName === "Others") {
      others = true;
    } else {
      const name = safeName(row.eventName);
      if (name === null) skipped += 1;
      else counts.set(name, (counts.get(name) ?? 0) + count);
    }
  }
  if (rows.length > 0 && unreadable === rows.length) throw shapeError();
  return { counts, skipped, unreadable, hidden: rows.length >= TOP_EVENTS || others || skipped > 0 || unreadable > 0 };
}

async function eventSeries(client, entry, projectId, windows, today, windowStart, notes) {
  const perWindow = [];
  let skipped = 0;
  let unreadable = 0;
  for (const window of windows) {
    const since = maxDay(window.from, windowStart);
    const until = minDay(window.to, today);
    let read = { counts: new Map(), hidden: false };
    if (since <= until) {
      read = readEventRows(await aggregate(client, EVENTS_AGGREGATE_PATH, projectId, "eventName", since, until, TOP_EVENTS));
      skipped += read.skipped;
      unreadable += read.unreadable;
    }
    perWindow.push(read);
  }
  const label = `${entry.key}/${entry.project}`;
  if (skipped > 0) notes.push(`${label}: ${skipped} event names skipped (not valid names)`);
  if (unreadable > 0) notes.push(`${label}: ${unreadable} event rows were unreadable`);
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
      const { counts, hidden } = perWindow[index];
      if (!counts.has(name) && hidden) return { ...base, value: null, completeness: "unknown" };
      return { ...base, value: counts.get(name) ?? 0, completeness: windowPartial(window, today, windowStart) ? "partial" : "complete" };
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
      ...(await monthlySeries(client, entry, projectId, range, windows, today, windowStart, notes)),
      ...(await dailySeries(client, entry, projectId, range, today, windowStart, notes)),
    ];
  } catch (error) {
    notes.push(`${label}: web analytics unavailable: ${errorClass(error, "web analytics")}`);
    return unknownWebAnalyticsSeries(entry, range, windows);
  }
  try {
    series.push(...(await eventSeries(client, entry, projectId, windows, today, windowStart, notes)));
  } catch (error) {
    notes.push(`${label}: custom events unavailable: ${errorClass(error, "web analytics events")}`);
  }
  return series;
}

export function webAnalyticsNote(windowStart, windowInfo) {
  return `web analytics: production data, UTC days, reporting window ${windowInfo.months} month(s) (${windowInfo.source}), days before ${windowStart} are unknown`;
}
