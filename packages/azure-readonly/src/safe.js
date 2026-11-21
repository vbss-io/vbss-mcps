export const INVALID_NAME = "(invalid name)";
export const OTHER = "other";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._()-]{0,79}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._()-]{0,39}( [A-Za-z0-9._()-]{1,40}){0,5}$/;
const QUOTA_ID = /^[A-Za-z0-9_-]{1,64}$/;
const GUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TYPE_PATH = /^[A-Za-z0-9./]{1,120}$/;
const CURRENCY = /^[A-Z]{3}$/;
const REGION = /^[a-z0-9]{2,40}$/;
const RESOURCE_TYPE = /^[A-Za-z0-9.]{1,80}\/[A-Za-z0-9.]{1,80}$/;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const MAX_LABEL = 80;

export function safeName(value) {
  return typeof value === "string" && NAME.test(value) ? value : INVALID_NAME;
}

export function safeLabel(value) {
  return typeof value === "string" && value.length <= MAX_LABEL && LABEL.test(value) ? value : INVALID_NAME;
}

export function safeQuotaId(value) {
  return typeof value === "string" && QUOTA_ID.test(value) ? value : INVALID_NAME;
}

export function safeGuid(value) {
  return typeof value === "string" && GUID_SHAPE.test(value) ? value.toLowerCase() : OTHER;
}

export function safeTypePath(value) {
  return typeof value === "string" && TYPE_PATH.test(value) ? value : OTHER;
}

export function safeEnum(value, allowed) {
  if (typeof value !== "string") return OTHER;
  const match = allowed.find((candidate) => candidate.toLowerCase() === value.toLowerCase());
  return match ?? OTHER;
}

export function safeCurrency(value) {
  return typeof value === "string" && CURRENCY.test(value) ? value : null;
}

export function safeRegion(value) {
  return typeof value === "string" && REGION.test(value) ? value : null;
}

export function safeResourceType(value) {
  return typeof value === "string" && RESOURCE_TYPE.test(value) ? value : OTHER;
}

export function safeDateKey(value) {
  if (typeof value !== "string" || !DATE_KEY.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? null : value;
}

export function safeInstant(value) {
  const parsed = typeof value === "string" || typeof value === "number" ? new Date(value) : null;
  return parsed === null || Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function safeEpochSeconds(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const instant = safeInstant(value * 1000);
  return instant !== null && instant.getUTCFullYear() >= 1970 && instant.getUTCFullYear() <= 9999 ? value : null;
}
