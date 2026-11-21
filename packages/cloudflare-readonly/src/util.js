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

export function messageOf(error, secrets = []) {
  return redact(error?.message ? error.message : String(error), secrets);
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

export function addDays(day, delta) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

export function eachDay(from, to) {
  const days = [];
  for (let day = from; day <= to; day = addDays(day, 1)) days.push(day);
  return days;
}

export function sumNullable(values) {
  let total = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) return null;
    total += value;
  }
  return Number.isFinite(total) ? total : null;
}

export function ratioOf(part, whole) {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return null;
  const ratio = part / whole;
  return Number.isFinite(ratio) && ratio >= 0 && ratio <= 1 ? ratio : null;
}

const GRAPHQL_PERMISSION_PATTERN = /access|permission|authori[sz]|forbidden|not allowed/i;
const GRAPHQL_UNAVAILABLE_PATTERN = /unknown field|cannot query|no such|not enabled|not available|unsupported|not supported/i;

export function classifyError(error, resource) {
  const status = error?.status ?? null;
  if (error?.code === "not_returned") return `not found or no access (${resource})`;
  if (error?.code === "network" || status === null) return `network error (${resource})`;
  if (status === 400) return `bad request (${resource})`;
  if (status === 401) return `unauthorized (${resource})`;
  if (status === 403) return `permission denied (${resource})`;
  if (status === 404) return `not found (${resource})`;
  if (status === 429) return `rate limited (${resource})`;
  if (status === 200) {
    const detail = String(error?.detail ?? "");
    if (GRAPHQL_PERMISSION_PATTERN.test(detail)) return `permission denied (${resource})`;
    if (GRAPHQL_UNAVAILABLE_PATTERN.test(detail)) return `dataset unavailable (${resource})`;
    if (Number.isFinite(error?.errorCount)) return `graphql error (${error.errorCount})`;
    return `cloudflare error (${resource})`;
  }
  return `cloudflare error ${status} (${resource})`;
}

export function floorDays(fromMs, toMs) {
  return Math.floor((toMs - fromMs) / 86400000);
}

export function plausibleDays(days) {
  return Number.isFinite(days) && days >= -3660 && days <= 3660 ? days : null;
}

export function dailyPoints(range, { earliest = null, today }, valueAt) {
  const points = [];
  const unknown = (from, to) => points.push({ from, to, value: null, completeness: "unknown" });
  if (earliest !== null && range.from < earliest) {
    const olderTo = addDays(earliest, -1);
    unknown(range.from, olderTo < range.to ? olderTo : range.to);
  }
  const liveFrom = earliest !== null && earliest > range.from ? earliest : range.from;
  const liveTo = range.to < today ? range.to : today;
  for (const day of eachDay(liveFrom, liveTo)) {
    const cell = valueAt(day);
    if (cell === null || cell === undefined || cell.value === null || cell.value === undefined) {
      unknown(day, day);
      continue;
    }
    points.push({
      from: day,
      to: day,
      value: cell.value,
      completeness: day >= today || cell.partial === true ? "partial" : "complete",
    });
  }
  const futureFrom = addDays(today, 1) > range.from ? addDays(today, 1) : range.from;
  if (futureFrom <= range.to) unknown(futureFrom, range.to);
  return points;
}

export function adaptiveWindow(range, today, windowDays = 30) {
  const earliest = addDays(today, -(windowDays - 1));
  const from = range.from > earliest ? range.from : earliest;
  const to = range.to < today ? range.to : today;
  return { earliest, query: from <= to ? { from, to } : null };
}

export async function fetchCapped(fetchRows, from, to, limit) {
  const whole = await fetchRows(from, to);
  if (whole.length < limit) return { rows: whole, cappedDays: new Set() };
  if (from === to) return { rows: whole, cappedDays: new Set([from]) };
  const rows = [];
  const cappedDays = new Set();
  for (const day of eachDay(from, to)) {
    const part = await fetchRows(day, day);
    rows.push(...part);
    if (part.length >= limit) cappedDays.add(day);
  }
  return { rows, cappedDays };
}
