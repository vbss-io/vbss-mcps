import { InputError } from "./util.js";

const DAY_MS = 86400000;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:T[\d:.]+Z?)?$/;

export function formatDay(date) {
  return date.toISOString().slice(0, 10);
}

export function validateTimeZone(value) {
  const text = String(value ?? "").trim();
  if (!text) return "UTC";
  const invalid = () => new Error(`GA4_TIMEZONE "${text}" is not a valid IANA time zone (e.g. America/Sao_Paulo)`);
  if (/^[+-]/.test(text)) throw invalid();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: text });
  } catch {
    throw invalid();
  }
  return text;
}

export function todayIn(now, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const pick = (type) => parts.find((part) => part.type === type).value;
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

function zoneOffsetMs(instant, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const pick = (type) => Number(parts.find((part) => part.type === type).value);
  const local = Date.UTC(pick("year"), pick("month") - 1, pick("day"), pick("hour"), pick("minute"), pick("second"));
  return local - Math.floor(instant.getTime() / 1000) * 1000;
}

export function zonedDayStart(day, timeZone) {
  const guess = parseDay(day, "day").getTime();
  const first = guess - zoneOffsetMs(new Date(guess), timeZone);
  return new Date(guess - zoneOffsetMs(new Date(first), timeZone));
}

export function zonedDayEnd(day, timeZone) {
  const next = formatDay(addDays(parseDay(day, "day"), 1));
  return new Date(zonedDayStart(next, timeZone).getTime() - 1000);
}

export function addDays(date, days) {
  return new Date(date.getTime() + days * DAY_MS);
}

export function parseDay(value, label) {
  const text = String(value ?? "").trim();
  const match = DAY_PATTERN.exec(text);
  if (!match) {
    throw new InputError(`${label} must be an ISO date (YYYY-MM-DD), got "${text}"`);
  }
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (formatDay(date) !== text.slice(0, 10)) {
    throw new InputError(`${label} is not a valid calendar date: "${text}"`);
  }
  return date;
}

export function parseRange(from, to, { maxDays = null } = {}) {
  const fromDate = parseDay(from, "from");
  const toDate = parseDay(to, "to");
  if (toDate < fromDate) {
    throw new InputError(`Invalid date range: to (${formatDay(toDate)}) is before from (${formatDay(fromDate)})`);
  }
  const spanDays = Math.round((toDate.getTime() - fromDate.getTime()) / DAY_MS) + 1;
  if (maxDays !== null && spanDays > maxDays) {
    throw new InputError(`Date range spans ${spanDays} days, the maximum is ${maxDays}`);
  }
  return { fromDate, toDate };
}

export function monthWindows(fromDate, toDate) {
  const windows = [];
  let year = fromDate.getUTCFullYear();
  let month = fromDate.getUTCMonth();
  for (;;) {
    const monthStart = new Date(Date.UTC(year, month, 1));
    if (monthStart > toDate) break;
    const monthEnd = new Date(Date.UTC(year, month + 1, 0));
    const start = monthStart < fromDate ? fromDate : monthStart;
    const end = monthEnd > toDate ? toDate : monthEnd;
    windows.push({
      key: `${year}-${String(month + 1).padStart(2, "0")}`,
      from: formatDay(start),
      to: formatDay(end),
      calendarStart: formatDay(monthStart),
      calendarEnd: formatDay(monthEnd),
    });
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return windows;
}

export function dayWindows(fromDate, toDate) {
  const windows = [];
  for (let day = fromDate; day <= toDate; day = addDays(day, 1)) {
    const key = formatDay(day);
    windows.push({ key, from: key, to: key, calendarStart: key, calendarEnd: key });
  }
  return windows;
}

export function isPartialWindow(window, today, lagDays) {
  if (window.from > window.calendarStart || window.to < window.calendarEnd) return true;
  const threshold = addDays(new Date(`${today}T00:00:00Z`), -lagDays);
  return window.to >= formatDay(threshold);
}
