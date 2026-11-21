import { addDays, addMonths, chunkRange, dayOfTimestamp, daysInRange, errorClass, maxDay, minDay, safeName } from "./util.js";
import { Count, EventRow, isValid, parseBody, shapeError, VisitRow, VisitsCount, VisitsPage } from "./schemas.js";

export const VISITS_AGGREGATE_PATH = "/v1/query/web-analytics/visits/aggregate";
export const VISITS_COUNT_PATH = "/v1/query/web-analytics/visits/count";
export const EVENTS_AGGREGATE_PATH = "/v1/query/web-analytics/events/aggregate";
export const TOP_EVENTS = 20;
const DAILY_CHUNK_DAYS = 90;
const PLAN_WINDOW_MONTHS = { hobby: 1, pro: 12, enterprise: 24 };
const RESOURCE = "web analytics";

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

function echoCovers(page, since, untilSent) {
  const echoSince = dayOfTimestamp(page.query?.since);
  const echoUntil = dayOfTimestamp(page.query?.until);
  return echoSince !== null && echoUntil !== null && echoSince <= since && echoUntil >= untilSent;
}

async function aggregate(client, path, projectId, by, since, until, limit) {
  const untilSent = addDays(until, 1);
  const page = parseBody(VisitsPage, await client.get(path, { projectId, by, since, until: untilSent, limit }), RESOURCE);
  return { rows: page.data, covers: echoCovers(page, since, untilSent) };
}

export async function probeWebAnalytics(client, projectId) {
  try {
    parseBody(VisitsCount, await client.get(VISITS_COUNT_PATH, { projectId }), RESOURCE);
    return { available: true, reason: null };
  } catch (error) {
    return { available: false, reason: errorClass(error, RESOURCE) };
  }
}

function numberField(value) {
  if (value === undefined || value === null) return { value: null, bad: false };
  return isValid(Count, value) ? { value, bad: false } : { value: null, bad: true };
}

function readVisitRows(rows, keyOf, firstKey, lastKey) {
  const map = new Map();
  const badKeys = new Set();
  let undated = 0;
  let readable = 0;
  for (const row of rows) {
    const parsed = VisitRow.safeParse(row);
    if (!parsed.success) {
      undated += 1;
      continue;
    }
    readable += 1;
    const key = keyOf(parsed.data.timestamp);
    if (key < firstKey || key > lastKey) {
      if (key > lastKey) continue;
      readable -= 1;
      undated += 1;
      continue;
    }
    const pageviews = numberField(parsed.data.pageviews);
    const visitors = numberField(parsed.data.visitors);
    if (map.has(key) || badKeys.has(key) || pageviews.bad || visitors.bad) {
      badKeys.add(key);
      map.delete(key);
    } else {
      map.set(key, { pageviews: pageviews.value, visitors: visitors.value });
    }
  }
  if (rows.length > 0 && readable === 0) throw shapeError(RESOURCE);
  return { map, badKeys, undated };
}

const dayKey = (value) => dayOfTimestamp(value);
const monthKey = (value) => dayOfTimestamp(value).slice(0, 7);

function valueFor(map, key, field, covered) {
  if (map.has(key)) return map.get(key)[field];
  return covered ? 0 : null;
}

function dayPoint(day, today, windowStart, state, field) {
  const unknown = { from: day, to: day, value: null, completeness: "unknown" };
  if (day < windowStart || day > today || state.unknownDays.has(day)) return unknown;
  const value = valueFor(state.map, day, field, state.coveredDays.has(day));
  if (value === null) return unknown;
  return { from: day, to: day, value, completeness: day === today ? "partial" : "complete" };
}

function buildDimensions(entry, extra = {}) {
  return { project: entry.project, vercelProject: entry.key, ...extra };
}

async function dailySeries(client, entry, projectId, range, today, windowStart, notes) {
  const since = maxDay(range.from, windowStart);
  const until = minDay(range.to, today);
  const state = { map: new Map(), unknownDays: new Set(), coveredDays: new Set() };
  let undated = 0;
  let bad = 0;
  if (since <= until) {
    for (const chunk of chunkRange(since, until, DAILY_CHUNK_DAYS)) {
      const page = await aggregate(client, VISITS_AGGREGATE_PATH, projectId, "day", chunk.from, chunk.to, 100);
      const read = readVisitRows(page.rows, dayKey, chunk.from, addDays(chunk.to, 1));
      for (const [day, value] of read.map) state.map.set(day, value);
      for (const day of read.badKeys) state.unknownDays.add(day);
      bad += read.badKeys.size;
      if (read.undated > 0) {
        undated += read.undated;
        for (const day of daysInRange(chunk.from, chunk.to)) state.unknownDays.add(day);
      }
      if (page.covers) for (const day of daysInRange(chunk.from, chunk.to)) state.coveredDays.add(day);
    }
  }
  const label = `${entry.key}/${entry.project}`;
  if (undated > 0) notes.push(`${label}: ${undated} daily web analytics rows without a readable date, the affected days are unknown`);
  if (bad > 0) notes.push(`${label}: ${bad} daily web analytics rows with unreadable or duplicate values, the affected days are unknown`);
  const days = daysInRange(range.from, range.to);
  const make = (metric, unit, field) => ({
    metric,
    unit,
    dimensions: buildDimensions(entry),
    points: days.map((day) => dayPoint(day, today, windowStart, state, field)),
  });
  return [make("page_views_daily", "pageviews", "pageviews"), make("visitors_daily", "visitors", "visitors")];
}

function windowPartial(window, today, windowStart) {
  return window.from !== window.monthStart || window.to !== window.monthEnd || window.to >= today || window.from < windowStart;
}

function monthlyPoint(window, today, windowStart, state, field) {
  const base = { from: window.from, to: window.to };
  const unknown = { ...base, value: null, completeness: "unknown" };
  if (window.to < windowStart || window.from > today || state.undated > 0 || state.badKeys.has(window.key)) return unknown;
  const value = valueFor(state.map, window.key, field, state.covers);
  if (value === null) return unknown;
  return { ...base, value, completeness: windowPartial(window, today, windowStart) ? "partial" : "complete" };
}

async function monthlySeries(client, entry, projectId, range, windows, today, windowStart, notes) {
  const since = maxDay(range.from, windowStart);
  const until = minDay(range.to, today);
  let state = { map: new Map(), badKeys: new Set(), undated: 0, covers: false };
  if (since <= until) {
    const page = await aggregate(client, VISITS_AGGREGATE_PATH, projectId, "month", since, until, 100);
    state = { ...readVisitRows(page.rows, monthKey, since.slice(0, 7), addDays(until, 1).slice(0, 7)), covers: page.covers };
  }
  const label = `${entry.key}/${entry.project}`;
  if (state.undated > 0) notes.push(`${label}: ${state.undated} monthly web analytics rows without a readable date, every month is unknown`);
  if (state.badKeys.size > 0) notes.push(`${label}: ${state.badKeys.size} monthly web analytics rows with unreadable or duplicate values, the affected months are unknown`);
  const make = (metric, unit, field) => ({
    metric,
    unit,
    dimensions: buildDimensions(entry),
    points: windows.map((window) => monthlyPoint(window, today, windowStart, state, field)),
  });
  return [make("page_views", "pageviews", "pageviews"), make("visitors", "visitors", "visitors")];
}

function readEventRows(rows) {
  const counts = new Map();
  let skipped = 0;
  let unreadable = 0;
  let others = false;
  for (const row of rows) {
    const parsed = EventRow.safeParse(row);
    if (!parsed.success) {
      unreadable += 1;
    } else if (parsed.data.eventName === "Others") {
      others = true;
    } else {
      const name = safeName(parsed.data.eventName);
      if (name === null) {
        skipped += 1;
      } else {
        const previous = counts.has(name) ? counts.get(name) : 0;
        const total = previous === null ? null : previous + parsed.data.count;
        counts.set(name, total !== null && total <= Number.MAX_SAFE_INTEGER ? total : null);
      }
    }
  }
  if (rows.length > 0 && unreadable === rows.length) throw shapeError(RESOURCE);
  return { counts, skipped, unreadable, hidden: rows.length >= TOP_EVENTS || others || skipped > 0 || unreadable > 0 };
}

async function eventSeries(client, entry, projectId, windows, today, windowStart, notes) {
  const perWindow = [];
  let skipped = 0;
  let unreadable = 0;
  for (const window of windows) {
    const since = maxDay(window.from, windowStart);
    const until = minDay(window.to, today);
    let read = { counts: new Map(), hidden: false, covers: false };
    if (since <= until) {
      const page = await aggregate(client, EVENTS_AGGREGATE_PATH, projectId, "eventName", since, until, TOP_EVENTS);
      read = { ...readEventRows(page.rows), covers: page.covers };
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
    for (const [name, count] of counts) totals.set(name, (totals.get(name) ?? 0) + (count ?? 0));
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
      const unknown = { ...base, value: null, completeness: "unknown" };
      if (window.to < windowStart || window.from > today) return unknown;
      const { counts, hidden, covers } = perWindow[index];
      const value = counts.has(name) ? counts.get(name) : !hidden && covers ? 0 : null;
      if (value === null) return unknown;
      return { ...base, value, completeness: windowPartial(window, today, windowStart) ? "partial" : "complete" };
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
    notes.push(`${label}: web analytics unavailable: ${errorClass(error, RESOURCE)}`);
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
  return `web analytics: production data, UTC days, reporting window ${windowInfo.months} month(s) (${windowInfo.source}), days before ${windowStart} are unknown, days absent from a response count as 0 only when the response echoes the requested range`;
}
