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

export function addDays(day, delta) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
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

export function localHour(date, timeZone) {
  const hour = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(date);
  return Number(hour);
}

export function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

const NUMERIC_PATTERN = /^-?\d+(\.\d+)?$/;

export function toNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && NUMERIC_PATTERN.test(value.trim())) return Number(value.trim());
  return null;
}

export function stripUrl(value) {
  return String(value).split("#")[0].split("?")[0];
}

const URL_VALUE_PATTERN = /^https?:\/\//i;
const QUERY_SUFFIX_PATTERN = /^[^\s?#]*[./][^\s?#]*[?#]|^[?#]/;
const URL_KEY_PATTERN = /url$/i;
const TITLE_KEY_PATTERN = /title/i;

export function sanitizeRow(row) {
  const output = {};
  for (const [key, value] of Object.entries(row ?? {})) {
    if (TITLE_KEY_PATTERN.test(key)) continue;
    if (typeof value === "string") {
      if (URL_KEY_PATTERN.test(key) || URL_VALUE_PATTERN.test(value) || QUERY_SUFFIX_PATTERN.test(value)) {
        output[key] = stripUrl(value);
      } else {
        const number = toNumber(value);
        output[key] = number === null ? value : number;
      }
    } else if (typeof value === "number") {
      output[key] = Number.isFinite(value) ? value : null;
    } else if (value === null || typeof value === "boolean") {
      output[key] = value;
    }
  }
  return output;
}

export function pick(row, ...names) {
  if (!row) return undefined;
  const wanted = names.map((name) => name.toLowerCase());
  for (const key of Object.keys(row)) {
    if (wanted.includes(key.toLowerCase())) return row[key];
  }
  return undefined;
}
