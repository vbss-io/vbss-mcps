export const INVALID_HOST = "(invalid host)";
export const INVALID_BUCKET = "(invalid bucket)";
export const OTHER = "other";

const LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2}))?$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_PRICE = 1e6;

function daysInMonth(year, month) {
  return [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

export function parseInstant(value) {
  if (typeof value !== "string") return null;
  const match = INSTANT_PATTERN.exec(value);
  if (match === null) return null;
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((index) => Number(match[index] ?? 0));
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offsetMs = 0;
  const zone = match[8];
  if (zone !== undefined && zone !== "Z") {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
    offsetMs = (zone[0] === "-" ? -1 : 1) * (offsetHour * 60 + offsetMinute) * 60000;
  }
  const fractionMs = match[7] === undefined ? 0 : Math.floor(Number(`0.${match[7]}`) * 1000);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, fractionMs) - offsetMs;
  return inSupportedYears(ms) ? ms : null;
}

const MIN_YEAR = 2000;
const MAX_YEAR = 2100;

function inSupportedYears(ms) {
  if (!Number.isFinite(ms)) return false;
  const year = new Date(ms).getUTCFullYear();
  return year >= MIN_YEAR && year <= MAX_YEAR;
}

export function isoOf(ms) {
  return inSupportedYears(ms) ? new Date(ms).toISOString() : null;
}

export function parseDay(value) {
  return typeof value === "string" && DAY_PATTERN.test(value) ? parseInstant(value) : null;
}

export function normalizeHostname(value) {
  if (typeof value !== "string") return null;
  const host = (value.endsWith(".") ? value.slice(0, -1) : value).toLowerCase();
  if (host.length === 0 || host.length > 253) return null;
  return host.split(".").every((label) => LABEL_PATTERN.test(label)) ? host : null;
}

export function withinZone(host, zoneName) {
  return zoneName !== null && (host === zoneName || host.endsWith(`.${zoneName}`));
}

export function bucketName(value) {
  return typeof value === "string" && BUCKET_PATTERN.test(value) ? value : INVALID_BUCKET;
}

export function validDay(value) {
  return parseDay(value) !== null;
}

export function dayOfInstant(value) {
  const ms = parseInstant(value);
  return ms === null ? null : isoOf(ms).slice(0, 10);
}

export function countOf(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function isBadNumber(value) {
  return value !== undefined && value !== null && countOf(value) === null;
}

export function priceOf(value) {
  return Number.isFinite(value) && value >= 0 && value < MAX_PRICE ? value : null;
}

export function enumValue(value, allowed) {
  if (typeof value !== "string") return OTHER;
  const key = value.toLowerCase();
  return allowed.has(key) ? key : OTHER;
}

export const ACTIONS = new Set([
  "allow",
  "block",
  "challenge",
  "js_challenge",
  "jschallenge",
  "managed_challenge",
  "managedchallenge",
  "log",
  "skip",
  "bypass",
  "connection_close",
  "rewrite",
  "route",
  "execute",
  "redirect",
  "challenge_solved",
  "challenge_failed",
  "challenge_bypassed",
  "jschallenge_solved",
  "jschallenge_failed",
  "jschallenge_bypassed",
  "managed_challenge_non_interactive",
  "managed_challenge_interactive",
  "managed_challenge_bypassed",
]);

export const SOURCES = new Set([
  "asn",
  "country",
  "ip",
  "iprange",
  "securitylevel",
  "zonelockdown",
  "waf",
  "firewallrules",
  "firewallmanaged",
  "firewallcustom",
  "uablock",
  "ratelimit",
  "bic",
  "hot",
  "l7ddos",
  "validation",
  "botfight",
  "botmanagement",
  "apishield",
  "sanitycheck",
]);

export const CERT_TYPES = new Set(["universal", "advanced", "total_tls", "custom", "legacy_custom", "keyless", "dedicated"]);

export const SUBSCRIPTION_STATES = new Set([
  "trial",
  "provisioned",
  "paid",
  "awaitingpayment",
  "cancelled",
  "canceled",
  "failed",
  "expired",
]);

export const ZONE_STATUSES = new Set(["active", "pending", "initializing", "moved", "deleted", "deactivated"]);

const PLANS = [
  ["free", "Free"],
  ["pro", "Pro"],
  ["business", "Business"],
  ["enterprise", "Enterprise"],
];

export function planClass(value) {
  if (typeof value !== "string") return OTHER;
  const first = value.trim().toLowerCase().split(/[\s_-]+/)[0];
  return PLANS.find(([key]) => key === first)?.[1] ?? OTHER;
}
