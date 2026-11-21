import { pickCurrency } from "./cost.js";

export const LAG_DAYS = 3;
export const DAY_MS = 86400000;
export const MAX_METRIC_DAYS = 31;

const CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$|^\d{3}$/;

export function codeOf(error) {
  const code = error?.code ?? error?.statusCode ?? null;
  const text = code === null ? null : String(code);
  return text !== null && CODE.test(text) ? text : null;
}

export function dayKeyOf(date) {
  return date.toISOString().slice(0, 10);
}

export function addDays(key, days) {
  const date = new Date(`${key}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return dayKeyOf(date);
}

export function diffDays(fromKey, toKey) {
  return Math.round((Date.parse(`${toKey}T00:00:00Z`) - Date.parse(`${fromKey}T00:00:00Z`)) / DAY_MS);
}

export function dailyKeys(fromKey, toKey) {
  const keys = [];
  for (let key = fromKey; key <= toKey; key = addDays(key, 1)) keys.push(key);
  return keys;
}

export function daysInMonthOf(key) {
  const year = Number(key.slice(0, 4));
  const month = Number(key.slice(5, 7));
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function monthWindows(fromDate, toDate) {
  const windows = [];
  let year = fromDate.getUTCFullYear();
  let month = fromDate.getUTCMonth();
  for (;;) {
    const monthStart = new Date(Date.UTC(year, month, 1));
    if (monthStart > toDate) break;
    const monthEnd = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59));
    const calendarEnd = monthEnd.toISOString().slice(0, 10);
    const start = monthStart < fromDate ? fromDate : monthStart;
    const end = monthEnd > toDate ? toDate : monthEnd;
    windows.push({
      key: `${year}-${String(month + 1).padStart(2, "0")}`,
      from: start.toISOString().slice(0, 10),
      to: end.toISOString().slice(0, 10),
      calendarEnd,
    });
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return windows;
}

const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

function validMonth(key) {
  return MONTH_KEY.test(key) ? key : null;
}

export function monthKeyOf(row) {
  const billing = row.BillingMonth;
  if (billing instanceof Date) return Number.isNaN(billing.getTime()) ? null : billing.toISOString().slice(0, 7);
  if (typeof billing === "string" && billing.length >= 7) return validMonth(billing.slice(0, 7));
  const usage = row.UsageDate;
  if (usage !== undefined && usage !== null) {
    const text = String(usage);
    if (/^\d{8}$/.test(text)) return validMonth(`${text.slice(0, 4)}-${text.slice(4, 6)}`);
  }
  return null;
}

export function valueOf(row) {
  for (const column of ["PreTaxCost", "Cost", "CostInBillingCurrency"]) {
    if (typeof row[column] === "number") {
      return { value: row[column], unit: pickCurrency(row) ?? "unknown" };
    }
  }
  if (typeof row.CostUSD === "number") return { value: row.CostUSD, unit: "USD" };
  return null;
}

export function isPartial(window, today) {
  if (window.calendarEnd >= today) return true;
  const threshold = new Date(`${today}T00:00:00Z`);
  threshold.setUTCDate(threshold.getUTCDate() - LAG_DAYS);
  return window.to >= threshold.toISOString().slice(0, 10);
}

export function pointsFor(windows, byMonth, today) {
  return windows.map((window) => {
    const value = byMonth.get(window.key);
    if (value === undefined) {
      return { from: window.from, to: window.to, value: null, completeness: "unknown" };
    }
    return {
      from: window.from,
      to: window.to,
      value,
      completeness: isPartial(window, today) ? "partial" : "complete",
    };
  });
}

export function isRecentDay(key, todayKey) {
  return key > addDays(todayKey, -LAG_DAYS);
}

export function dayPoint(key, value, completeness) {
  if (value === null || value === undefined || Number.isNaN(value)) {
    return { from: key, to: key, value: null, completeness: "unknown" };
  }
  return { from: key, to: key, value, completeness };
}

export function makeSeries(metric, unit, dimensions, points) {
  return { metric, unit, dimensions, points };
}

export function currentWindow(fromDate, toDate, now) {
  const todayKey = dayKeyOf(now);
  const fromKey = dayKeyOf(fromDate);
  const toKey = dayKeyOf(toDate);
  return { todayKey, includesToday: fromKey <= todayKey && toKey >= todayKey };
}

export function metricWindow(fromDate, toDate, now) {
  const todayKey = dayKeyOf(now);
  const toKey = dayKeyOf(toDate) < todayKey ? dayKeyOf(toDate) : todayKey;
  const earliest = addDays(toKey, -(MAX_METRIC_DAYS - 1));
  const fromKey = dayKeyOf(fromDate) > earliest ? dayKeyOf(fromDate) : earliest;
  if (fromKey > toKey) return null;
  return { fromKey, toKey, todayKey, clipped: fromKey > dayKeyOf(fromDate), keys: dailyKeys(fromKey, toKey) };
}

export function createMemo() {
  const store = new Map();
  return (key, fn) => {
    if (!store.has(key)) store.set(key, Promise.resolve().then(fn));
    return store.get(key);
  };
}

export function seriesSortKey(series) {
  const { organization = "", subscriptionId = "", ...rest } = series.dimensions;
  return [series.metric === "cost" ? "0" : series.metric, organization, subscriptionId, ...Object.keys(rest).sort().map((k) => rest[k])].join("|");
}
