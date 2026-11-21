export const INVALID_HOST = "(invalid host)";
export const INVALID_BUCKET = "(invalid bucket)";
export const OTHER = "other";

const LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

export function normalizeHostname(value) {
  if (typeof value !== "string") return null;
  const host = value.toLowerCase();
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
  if (typeof value !== "string" || !DAY_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function dayOfInstant(value) {
  if (typeof value !== "string" || !INSTANT_PATTERN.test(value)) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  const day = value.slice(0, 10);
  return validDay(day) ? day : null;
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
