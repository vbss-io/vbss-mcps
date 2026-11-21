export const REDACTED = "[REDACTED]";

export class SafeError extends Error {
  constructor(message) {
    super(message);
    this.name = "SafeError";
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
  return output.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`);
}

const SYSTEM_CODE = /^E[A-Z0-9_]{2,20}$/;

export function systemCode(error) {
  return typeof error?.code === "string" && SYSTEM_CODE.test(error.code) ? error.code : null;
}

export function messageOf(error, secrets = []) {
  if (error?.safe === true && typeof error.message === "string") return redact(error.message, secrets);
  const code = systemCode(error);
  return code === null ? "internal error" : `internal error (${code})`;
}

const ERROR_CLASSES = [
  /^bad request$/,
  /^unauthorized$/,
  /^permission denied \(project insights\)$/,
  /^not found$/,
  /^rate limited$/,
  /^clarity error [1-5]\d{2}$/,
  /^network error$/,
  /^unrecognized response shape \(live insights\)$/,
  /^unexpected response \(live insights\)$/,
  /^internal error( \(E[A-Z0-9_]{2,20}\))?$/,
];
export const UNKNOWN_ERROR = "unknown error";

export function errorClassOf(value) {
  return typeof value === "string" && ERROR_CLASSES.some((pattern) => pattern.test(value)) ? value : UNKNOWN_ERROR;
}

export const MIN_YEAR = 2000;
export const MAX_YEAR = 2100;
export const DAY_MS = 86400000;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

export function isRealDay(value) {
  if (typeof value !== "string" || !DAY_PATTERN.test(value)) return false;
  const year = Number(value.slice(0, 4));
  if (year < MIN_YEAR || year > MAX_YEAR) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function parseInstant(value, { maxMs = Number.POSITIVE_INFINITY } = {}) {
  if (typeof value !== "string" || !INSTANT_PATTERN.test(value)) return null;
  if (!isRealDay(value.slice(0, 10))) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const year = new Date(ms).getUTCFullYear();
  if (year < MIN_YEAR || year > MAX_YEAR || ms > maxMs) return null;
  return ms;
}

export function normalizeDay(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new SafeError(`${label} is required (ISO date)`);
  }
  const text = value.trim();
  const day = DAY_PATTERN.test(text) ? text : text.slice(0, 10);
  if (!isRealDay(day)) {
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
  const spanDays = (Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS + 1;
  if (spanDays > MAX_RANGE_DAYS) {
    throw new SafeError(`Date range spans ${spanDays} days, the maximum is ${MAX_RANGE_DAYS}`);
  }
  return { from: fromDay, to: toDay };
}

export function addDays(day, delta) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(fromDay, toDay) {
  const days = [];
  for (let day = fromDay; day <= toDay; day = addDays(day, 1)) days.push(day);
  return days;
}

export function validateTimezone(zone) {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function localDay(date, timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

function offsetMs(ms, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type) => Number(parts.find((part) => part.type === type).value);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - Math.floor(ms / 1000) * 1000;
}

export function zonedMidnight(day, timeZone) {
  const guess = Date.parse(`${day}T00:00:00Z`);
  const first = guess - offsetMs(guess, timeZone);
  return guess - offsetMs(first, timeZone);
}

const NUMERIC_PATTERN = /^-?\d+(\.\d+)?$/;

export function toNumber(value) {
  let number = null;
  if (typeof value === "number") number = value;
  else if (typeof value === "string" && NUMERIC_PATTERN.test(value.trim())) number = Number(value.trim());
  if (number === null || !Number.isFinite(number)) return null;
  return number === 0 ? 0 : number;
}

export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pick(row, ...names) {
  if (!row) return undefined;
  const wanted = names.map((name) => name.toLowerCase());
  for (const key of Object.keys(row)) {
    if (wanted.includes(key.toLowerCase())) return row[key];
  }
  return undefined;
}
