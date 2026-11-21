import { createHash } from "node:crypto";

export const REDACTED = "[REDACTED]";
export const INVALID_MARKER = "(invalid)";
export const MIN_YEAR = 2000;
export const MAX_YEAR = 2100;

export class SafeError extends Error {
  constructor(message) {
    super(message);
    this.name = "SafeError";
    this.safe = true;
  }
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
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

const TOKEN_SHAPE = /\b(?:act|rft|clt)\.[A-Za-z0-9._~*!-]{6,}/g;
const FORM_FIELD = /\b(client_secret|refresh_token|access_token|code_verifier|code)=([^&\s"']+)/gi;
const JSON_FIELD = /("(?:client_secret|refresh_token|access_token|code_verifier)"\s*:\s*")[^"]*(")/gi;

export function redact(text, secrets = []) {
  let output = String(text);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      output = output.split(secret).join(REDACTED);
    }
  }
  return output
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=*!-]+/gi, `$1${REDACTED}`)
    .replace(TOKEN_SHAPE, REDACTED)
    .replace(FORM_FIELD, `$1=${REDACTED}`)
    .replace(JSON_FIELD, `$1${REDACTED}$2`);
}

export function messageOf(error, secrets = []) {
  if (error?.safe !== true || typeof error.message !== "string") return "unexpected error";
  return redact(error.message, secrets);
}

const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const DAY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;
const ERROR_CLASS = /^(?:bad request|unauthorized|not found|rate limited|network error|unexpected error|tiktok error \d{3}|permission denied \((?:user info|video list|oauth token)\)|(?:unrecognized response shape|unexpected response) \((?:user info|video list|oauth token)\))$/;

export function parseInstant(value) {
  if (typeof value !== "string" || !INSTANT_PATTERN.test(value)) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  const year = new Date(parsed).getUTCFullYear();
  return year >= MIN_YEAR && year <= MAX_YEAR ? new Date(parsed).toISOString() : null;
}

export function isValidDay(value) {
  if (typeof value !== "string" || !DAY_SHAPE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return false;
  const year = parsed.getUTCFullYear();
  return year >= MIN_YEAR && year <= MAX_YEAR;
}

export function errorClassOf(value) {
  return typeof value === "string" && ERROR_CLASS.test(value) ? value : INVALID_MARKER;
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
      if (!error?.retryable || attempt === retries) throw error;
      const delay = error.retryAfterMs ?? (attempt + 1) * 2000;
      await sleep(Math.min(delay, MAX_RETRY_DELAY_MS));
    }
  }
}

export function validateTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
  } catch {
    throw new SafeError("TIKTOK_TIMEZONE is not a valid IANA time zone (for example America/Sao_Paulo)");
  }
  return timeZone;
}

export function localDay(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function normalizeDay(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new SafeError(`${label} is required (ISO date)`);
  }
  const text = value.trim();
  const day = DAY_PATTERN.test(text) ? text : text.slice(0, 10);
  const parsed = new Date(`${day}T00:00:00Z`);
  if (!DAY_PATTERN.test(day) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new SafeError(`Invalid ${label}: "${value}"`);
  }
  return day;
}

export const MAX_RANGE_DAYS = 400;

export function parseRange(from, to) {
  const fromDay = normalizeDay(from, "from");
  const toDay = normalizeDay(to, "to");
  if (toDay < fromDay) {
    throw new SafeError(`Invalid date range: to (${to}) is before from (${from})`);
  }
  const spanDays = (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86400000 + 1;
  if (spanDays > MAX_RANGE_DAYS) {
    throw new SafeError(`Date range spans ${spanDays} days, the maximum is ${MAX_RANGE_DAYS}`);
  }
  return { from: fromDay, to: toDay };
}

export function addDays(day, delta) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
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

export function dayStartMs(day, timeZone) {
  const [year, month, date] = day.split("-").map(Number);
  const guess = Date.UTC(year, month - 1, date);
  let low = Math.floor((guess - 15 * 3600000) / 1000);
  let high = Math.floor((guess + 13 * 3600000) / 1000);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (localDay(new Date(middle * 1000), timeZone) >= day) high = middle;
    else low = middle + 1;
  }
  return low * 1000;
}

export function dayEndMs(day, timeZone) {
  return dayStartMs(addDays(day, 1), timeZone) - 1000;
}
