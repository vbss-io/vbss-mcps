import { createHash } from "node:crypto";

export const REDACTED = "[REDACTED]";

export class OwnError extends Error {
  constructor(message) {
    super(message);
    this.name = "OwnError";
    this.safe = true;
  }
}

export function textResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

export function errorResult(message) {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

export function truncatedResult(data, maxChars = 100000) {
  const output = JSON.stringify(data, null, 2);
  if (output.length <= maxChars) {
    return { content: [{ type: "text", text: output }] };
  }
  return {
    content: [{
      type: "text",
      text: output.slice(0, maxChars) + `\n\n... TRUNCATED (${output.length} chars). Narrow your query.`,
    }],
  };
}

export function redact(text, secrets = []) {
  let output = String(text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      output = output.split(secret).join(REDACTED);
    }
  }
  return output
    .replace(/((?:access_token|client_secret|ig_exchange_token)=)[^&\s"'<>]+/gi, `$1${REDACTED}`)
    .replace(/("(?:access_token|client_secret)"\s*:\s*")[^"]*(")/gi, `$1${REDACTED}$2`)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`);
}

export function messageOf(error, secrets = []) {
  if (error?.safe === true && typeof error.message === "string") return redact(error.message, secrets);
  return "unexpected error";
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function pathSegment(value) {
  const text = String(value);
  if (text === "" || text === "." || text === "..") {
    throw new OwnError("Invalid path segment");
  }
  return encodeURIComponent(text);
}

export function parseRetryAfter(value, nowMs = Date.now()) {
  if (value === null || value === undefined || value === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - nowMs);
}

const MAX_RETRY_DELAY_MS = 60000;

export function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry(fn, { retries = 2, sleep = defaultSleep } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (error?.retryable !== true || attempt === retries) throw error;
      const delay = error.retryAfterMs ?? (attempt + 1) * 5000;
      await sleep(Math.min(delay, MAX_RETRY_DELAY_MS));
    }
  }
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;

export function normalizeDay(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new OwnError(`${label} is required (ISO date)`);
  }
  const text = value.trim();
  const day = DAY_PATTERN.test(text) ? text : text.slice(0, 10);
  const parsed = new Date(`${day}T00:00:00Z`);
  if (!DAY_PATTERN.test(day) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new OwnError(`Invalid ${label}: "${text.slice(0, 40)}"`);
  }
  return day;
}

export function addDays(day, count) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(fromDay, toDay) {
  const days = [];
  for (let day = fromDay; day <= toDay; day = addDays(day, 1)) days.push(day);
  return days;
}

export function spanDays(fromDay, toDay) {
  return (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS + 1;
}

export const MAX_RANGE_DAYS = 400;

export function parseRange(from, to) {
  const fromDay = normalizeDay(from, "from");
  const toDay = normalizeDay(to, "to");
  if (toDay < fromDay) {
    throw new OwnError(`Invalid date range: to (${toDay}) is before from (${fromDay})`);
  }
  const span = spanDays(fromDay, toDay);
  if (span > MAX_RANGE_DAYS) {
    throw new OwnError(`Date range spans ${span} days, the maximum is ${MAX_RANGE_DAYS}`);
  }
  return { from: fromDay, to: toDay };
}

export function monthWindows(fromDay, toDay) {
  const windows = [];
  let year = Number(fromDay.slice(0, 4));
  let month = Number(fromDay.slice(5, 7)) - 1;
  for (;;) {
    const monthStart = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
    if (monthStart > toDay) break;
    const monthEnd = new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
    windows.push({
      key: monthStart.slice(0, 7),
      from: monthStart < fromDay ? fromDay : monthStart,
      to: monthEnd > toDay ? toDay : monthEnd,
      monthStart,
      monthEnd,
    });
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return windows;
}

export function isPartialWindow(window, today) {
  return window.from !== window.monthStart || window.to !== window.monthEnd || window.to >= today;
}

export function validateTimezone(timeZone) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new OwnError("INSTAGRAM_TIMEZONE is not a valid IANA timezone");
  }
  return timeZone;
}

function zoneParts(ms, timeZone) {
  const parts = {};
  for (const part of new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms))) {
    parts[part.type] = Number(part.value);
  }
  return parts;
}

export function dayInZone(input, timeZone) {
  const parts = zoneParts(input instanceof Date ? input.getTime() : input, timeZone);
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function offsetMs(ms, timeZone) {
  const parts = zoneParts(ms, timeZone);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(ms / 1000) * 1000;
}

export function zonedDayStartMs(day, timeZone) {
  const guess = Date.parse(`${day}T00:00:00Z`);
  const first = guess - offsetMs(guess, timeZone);
  return guess - offsetMs(first, timeZone);
}

export function zonedDayEndMs(day, timeZone) {
  return zonedDayStartMs(addDays(day, 1), timeZone) - 1000;
}

export function toEpochSeconds(ms) {
  return Math.floor(ms / 1000);
}

export const MIN_YEAR = 2000;
export const MAX_YEAR = 2100;

const GRAPH_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:?\d{2})$/;
const DAY_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isCalendarDay(year, month, day) {
  if (month < 1 || month > 12 || day < 1) return false;
  return new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day;
}

export function isPlausibleDay(value) {
  if (typeof value !== "string") return false;
  const match = DAY_SHAPE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return year >= MIN_YEAR && year <= MAX_YEAR && isCalendarDay(year, month, day);
}

export function parseGraphTime(value) {
  if (typeof value !== "string") return NaN;
  const match = GRAPH_TIME.exec(value);
  if (!match) return NaN;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  if (!isCalendarDay(year, month, day) || hour > 23 || minute > 59 || second > 59) return NaN;
  if (match[7] !== "Z" && (Number(match[7].slice(1, 3)) > 14 || Number(match[7].slice(-2)) > 59)) return NaN;
  const ms = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(ms)) return NaN;
  const utcYear = new Date(ms).getUTCFullYear();
  if (year < MIN_YEAR || year > MAX_YEAR || utcYear < MIN_YEAR || utcYear > MAX_YEAR) return NaN;
  return ms;
}

export function canonicalInstant(value) {
  const ms = parseGraphTime(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}
