export const REDACTED = "[REDACTED]";

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}

export const MIN_YEAR = 2000;
export const MAX_YEAR = 2100;
export const MIN_EPOCH_SECONDS = Date.UTC(MIN_YEAR, 0, 1) / 1000;
export const MAX_EPOCH_SECONDS = Date.UTC(MAX_YEAR, 11, 31, 23, 59, 59) / 1000;
export const UNATTRIBUTED = "unattributed";

const KEY_PATTERN = /\b(?:rk|sk|pk)_(?:live|test)_[A-Za-z0-9*_]+/g;
const ACCOUNT_ID_PATTERN = /\bacct_[A-Za-z0-9]+/g;
const BEARER_PATTERN = /(Bearer\s+)[A-Za-z0-9._~+/=*-]+/gi;
const OBJECT_ID_PATTERN = /\b(?:cus|pi|ch|in|sub|re|dp|du|py|pyr|po|txn|price|prod|cs|pm|src|card|ba|seti|si|ii|il|fee|tr|acct)_[A-Za-z0-9]+/g;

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
    .replace(KEY_PATTERN, REDACTED)
    .replace(ACCOUNT_ID_PATTERN, REDACTED)
    .replace(OBJECT_ID_PATTERN, REDACTED)
    .replace(BEARER_PATTERN, `$1${REDACTED}`);
}

export function errorClass(error, { permission = null } = {}) {
  if (error?.name === "ValidationError") return String(error.message);
  if (error?.name !== "StripeApiError") return "unexpected error";
  if (typeof error.className === "string") return error.className;
  const status = error.status ?? null;
  if (!Number.isInteger(status)) return "network error";
  if (status === 400) return "bad request";
  if (status === 401) return "unauthorized";
  if (status === 403) return permission === null ? "permission denied" : `permission denied (${permission})`;
  if (status === 404) return "not found";
  if (status === 429) return "rate limited";
  return `stripe error ${status}`;
}

export function pathSegment(value) {
  const text = String(value);
  if (text === "" || text === "." || text === "..") {
    throw new Error(`Invalid path segment "${text}"`);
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

function isRetryable(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

export function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry(fn, { retries = 2, sleep = defaultSleep } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isRetryable(error?.status) || attempt === retries) throw error;
      const delay = error.retryAfterMs ?? 1000 * 2 ** attempt;
      await sleep(Math.min(delay, MAX_RETRY_DELAY_MS));
    }
  }
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_DAY_TEXT = /^[0-9A-Za-z:+. -]{1,40}$/;

export function normalizeDay(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ValidationError(`${label} is required (ISO date)`);
  }
  const text = value.trim();
  const day = DAY_PATTERN.test(text) ? text : text.slice(0, 10);
  const parsed = new Date(`${day}T00:00:00Z`);
  if (!DAY_PATTERN.test(day) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new ValidationError(SAFE_DAY_TEXT.test(text) ? `Invalid ${label}: "${text}"` : `Invalid ${label}: not an ISO date`);
  }
  const year = Number(day.slice(0, 4));
  if (year < MIN_YEAR || year > MAX_YEAR) {
    throw new ValidationError(`Invalid ${label}: year must be between ${MIN_YEAR} and ${MAX_YEAR}`);
  }
  return day;
}

export const MAX_RANGE_DAYS = 400;

export function addDays(day, amount) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + amount * 86400000).toISOString().slice(0, 10);
}

export function parseRange(from, to) {
  const fromDay = normalizeDay(from, "from");
  const toDay = normalizeDay(to, "to");
  if (toDay < fromDay) {
    throw new ValidationError(`Invalid date range: to (${toDay}) is before from (${fromDay})`);
  }
  const spanDays = (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86400000 + 1;
  if (spanDays > MAX_RANGE_DAYS) {
    throw new ValidationError(`Date range spans ${spanDays} days, the maximum is ${MAX_RANGE_DAYS}`);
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

const formatters = new Map();

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone) {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

function partsOf(ms, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(new Date(ms));
  const read = (type) => Number(parts.find((part) => part.type === type).value);
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    second: read("second"),
  };
}

export function dayOf(ms, timeZone) {
  const parts = partsOf(ms, timeZone);
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

export function dayStartMs(day, timeZone) {
  const [year, month, date] = day.split("-").map(Number);
  const guess = Date.UTC(year, month - 1, date);
  let low = Math.floor((guess - 15 * 3600000) / 1000);
  let high = Math.floor((guess + 13 * 3600000) / 1000);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (dayOf(middle * 1000, timeZone) >= day) high = middle;
    else low = middle + 1;
  }
  return low * 1000;
}

export function dayStartSeconds(day, timeZone) {
  return Math.ceil(dayStartMs(day, timeZone) / 1000);
}

export function bucketOf(seconds, timeZone, groupBy) {
  const day = dayOf(seconds * 1000, timeZone);
  return groupBy === "day" ? day : day.slice(0, 7);
}

export function isoOfSeconds(seconds) {
  if (!Number.isInteger(seconds) || seconds < MIN_EPOCH_SECONDS || seconds > MAX_EPOCH_SECONDS) return null;
  return new Date(seconds * 1000).toISOString();
}
