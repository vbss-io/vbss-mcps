export const REDACTED = "[REDACTED]";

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
  return output.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`);
}

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = "InputError";
  }
}

export function pathSegment(value) {
  const text = String(value);
  if (text === "" || text === "." || text === "..") {
    throw new InputError(`Invalid path segment "${text}"`);
  }
  return encodeURIComponent(text);
}

export function describeError(error, resource = "request", secrets = []) {
  if (error?.name === "VercelApiError" || error?.name === "InputError") return redact(error.message, secrets);
  return `unexpected response (${resource})`;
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
      if (error?.status !== 429 || attempt === retries) throw error;
      const delay = error.retryAfterMs ?? (attempt + 1) * 5000;
      await sleep(Math.min(delay, MAX_RETRY_DELAY_MS));
    }
  }
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function normalizeDay(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InputError(`${label} is required (ISO date)`);
  }
  const text = value.trim();
  const day = DAY_PATTERN.test(text) ? text : text.slice(0, 10);
  const parsed = new Date(`${day}T00:00:00Z`);
  if (!DAY_PATTERN.test(day) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) {
    throw new InputError(`Invalid ${label}: "${value}"`);
  }
  return day;
}

export const MAX_RANGE_DAYS = 400;

export function parseRange(from, to) {
  const fromDay = normalizeDay(from, "from");
  const toDay = normalizeDay(to, "to");
  if (toDay < fromDay) {
    throw new InputError(`Invalid date range: to (${to}) is before from (${from})`);
  }
  const spanDays = (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86400000 + 1;
  if (spanDays > MAX_RANGE_DAYS) {
    throw new InputError(`Date range spans ${spanDays} days, the maximum is ${MAX_RANGE_DAYS}`);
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

const DAY_MS = 86400000;

export function addDays(day, count) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS).toISOString().slice(0, 10);
}

export function addMonths(day, count) {
  const source = new Date(`${day}T00:00:00Z`);
  const target = new Date(Date.UTC(source.getUTCFullYear(), source.getUTCMonth() + count, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(source.getUTCDate(), last));
  return target.toISOString().slice(0, 10);
}

export function maxDay(a, b) {
  return a > b ? a : b;
}

export function minDay(a, b) {
  return a < b ? a : b;
}

export function daysInRange(from, to) {
  const days = [];
  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
  return days;
}

export function chunkRange(from, to, size) {
  const chunks = [];
  for (let start = from; start <= to; start = addDays(start, size)) {
    chunks.push({ from: start, to: minDay(addDays(start, size - 1), to) });
  }
  return chunks;
}

export function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[rank - 1];
}

export function average(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

const HOSTNAME_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_ .-]{0,60}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export const INVALID_DOMAIN = "(invalid domain)";
export const INVALID_PROJECT = "(invalid project)";

export function validHostname(value) {
  if (typeof value !== "string" || value.length > 253) return false;
  const host = value.startsWith("*.") ? value.slice(2) : value;
  const labels = host.split(".");
  return labels.every((label) => HOSTNAME_LABEL.test(label) && !tokenLike(label));
}

export function hostnameOrNull(value) {
  return validHostname(value) ? value : null;
}

export function domainName(value) {
  return validHostname(value) ? value : INVALID_DOMAIN;
}

export function projectName(value) {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && PROJECT_NAME.test(value) ? value : INVALID_PROJECT;
}

export function enumOrOther(value, allowed) {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && allowed.has(value) ? value : "other";
}

function tokenLike(text) {
  return (text.match(/[A-Za-z0-9]{16,}/g) ?? []).some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));
}

function hostileRun(text) {
  return /\d{5,}/.test(text) || tokenLike(text);
}

export function safeName(value) {
  return typeof value === "string" && SAFE_NAME.test(value) && !hostileRun(value) ? value : null;
}

export function safeCode(value) {
  return typeof value === "string" && SAFE_CODE.test(value) && !hostileRun(value) ? value : null;
}

export function safeId(value) {
  return typeof value === "string" && SAFE_ID.test(value) ? value : null;
}

export function dayOfTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value) || Number.isNaN(Date.parse(value))) return null;
  return value.slice(0, 10);
}

const STATUS_CLASSES = new Map([
  [400, "bad request"],
  [401, "unauthorized"],
  [402, "plan required"],
  [403, "permission denied"],
  [404, "not found"],
  [422, "bad request"],
  [429, "rate limited"],
]);

export function statusClass(status) {
  return STATUS_CLASSES.get(status) ?? `vercel error ${status}`;
}

export function errorClass(error, resource) {
  if (error?.name !== "VercelApiError") return `unexpected response (${resource})`;
  const status = error.status ?? null;
  if (status === null) return `network error (${resource})`;
  if (status === 200) return `unrecognized response shape (${resource})`;
  return `${statusClass(status)} (${resource})`;
}

export function isGateError(error) {
  return [401, 402, 403, 404].includes(error?.status);
}
