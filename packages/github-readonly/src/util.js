export const REDACTED = "[REDACTED]";

const TOKEN_PATTERN = /\b(?:github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9]+)/g;
const BEARER_PATTERN = /(Bearer\s+)[A-Za-z0-9._~+/=*-]+/gi;
const SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;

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
  return output.replace(TOKEN_PATTERN, REDACTED).replace(BEARER_PATTERN, `$1${REDACTED}`);
}

export function messageOf(error, secrets = []) {
  return redact(error?.message ? error.message : String(error), secrets);
}

export function errorClass(error, { permission = null } = {}) {
  if (error?.name !== "GithubApiError") return "internal error";
  if (error.kind === "shape") return "unexpected response";
  const status = error.status ?? null;
  if (status === null) return "network error";
  if (status === 401) return "credential rejected";
  if (error.rateLimited || status === 429) return "rate limited";
  if (status === 404) return "not found";
  if (status === 403) return permission === null ? "permission denied" : `permission denied (${permission})`;
  return `github error ${status}`;
}

export function isSegment(value) {
  return SEGMENT_PATTERN.test(value) && value !== "." && value !== "..";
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

export const MAX_RETRY_DELAY_MS = 60000;

function isRetryable(error) {
  const status = error?.status;
  return error?.rateLimited === true || status === 429 || (status >= 500 && status <= 599);
}

export function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry(fn, { retries = 2, sleep = defaultSleep } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isRetryable(error) || attempt === retries) throw error;
      const delay = error.retryAfterMs ?? 1000 * 2 ** attempt;
      if (delay > MAX_RETRY_DELAY_MS) throw error;
      await sleep(delay);
    }
  }
}

export function nextLink(header) {
  if (typeof header !== "string") return null;
  for (const part of header.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match) return match[1];
  }
  return null;
}

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function normalizeDay(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} is required (ISO date)`);
  }
  const text = value.trim();
  const day = DAY_PATTERN.test(text) ? text : text.slice(0, 10);
  const parsed = new Date(`${day}T00:00:00Z`);
  if (!DAY_PATTERN.test(day) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new Error(`Invalid ${label}: "${value}"`);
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
    throw new Error(`Invalid date range: to (${to}) is before from (${from})`);
  }
  const spanDays = (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86400000 + 1;
  if (spanDays > MAX_RANGE_DAYS) {
    throw new Error(`Date range spans ${spanDays} days, the maximum is ${MAX_RANGE_DAYS}`);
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

export function dayOf(ms, timeZone) {
  const parts = formatterFor(timeZone).formatToParts(new Date(ms));
  const read = (type) => parts.find((part) => part.type === type).value;
  return `${read("year").padStart(4, "0")}-${read("month")}-${read("day")}`;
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

export function dayEndMs(day, timeZone) {
  return dayStartMs(addDays(day, 1), timeZone) - 1000;
}

export function isoSeconds(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function monthOf(ms, timeZone) {
  return dayOf(ms, timeZone).slice(0, 7);
}
