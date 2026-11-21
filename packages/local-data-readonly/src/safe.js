const SHAPE = /^[A-Za-z0-9]+(?:[._:-][A-Za-z0-9]+)*$/;
const DIGITS_ONLY = /^\d{1,6}$/;
const LONG_DIGIT_RUN = /\d{5,}/;
const TOKEN_RUN = /[A-Za-z0-9]{16,}/g;
const MAX_LENGTH = 48;
const MAX_DIGITS = 8;
const MAX_NUMBER_DIGITS = 6;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_PATH_DIGITS = 8;
const MAX_PATH_LENGTH = 200;
export const MAX_MAGNITUDE = 1e15;
export const OTHER_GROUP = "(other)";
export const REAL_OTHER = "(other: value)";
export const UNSAFE_PATH = "(unsafe path)";
export const UNSAFE_NAME = "(invalid)";

export class OwnError extends Error {}

function looksLikeToken(text) {
  const runs = text.match(TOKEN_RUN) ?? [];
  return runs.some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));
}

function acceptableText(text) {
  if (DIGITS_ONLY.test(text)) return true;
  if (text.length > MAX_LENGTH || !SHAPE.test(text) || LONG_DIGIT_RUN.test(text) || looksLikeToken(text)) return false;
  return (text.match(/\d/g) ?? []).length <= MAX_DIGITS;
}

export function safeDimensionText(raw) {
  if (typeof raw === "boolean") return String(raw);
  if (typeof raw === "number") {
    const text = String(raw);
    return Number.isSafeInteger(raw) && raw >= 0 && text.length <= MAX_NUMBER_DIGITS ? text : null;
  }
  return typeof raw === "string" && acceptableText(raw) ? raw : null;
}

export function inRange(value) {
  return Number.isFinite(value) && Math.abs(value) <= MAX_MAGNITUDE;
}

function safeSegment(segment) {
  return SAFE_SEGMENT.test(segment) && (segment.match(/\d/g) ?? []).length <= MAX_PATH_DIGITS;
}

export function shownPath(value) {
  if (typeof value !== "string" || value.length > MAX_PATH_LENGTH) return UNSAFE_PATH;
  return value.split("/").every(safeSegment) ? value : UNSAFE_PATH;
}

export function shownName(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value) ? value : UNSAFE_NAME;
}

const FILE_ERRORS = new Map([
  ["ENOENT", "not found"],
  ["EACCES", "permission denied"],
  ["EPERM", "permission denied"],
  ["EISDIR", "not a file"],
  ["ENOTDIR", "not a directory"],
  ["ELOOP", "too many links"],
]);

export function errorClass(error) {
  if (error instanceof OwnError) return error.message;
  if (error instanceof SyntaxError) return "not valid JSON";
  return FILE_ERRORS.get(error?.code) ?? "unreadable";
}
