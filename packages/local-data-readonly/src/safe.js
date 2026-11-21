const SAFE_TEXT = /^[A-Za-z0-9][A-Za-z0-9 ._:/()+-]{0,63}$/;
const SAFE_PATH = /^[A-Za-z0-9][A-Za-z0-9 ._()+/-]{0,199}$/;
const LONG_DIGIT_RUN = /\d{7,}/;
const TOKEN_RUN = /[A-Za-z0-9]{24,}/g;
const MAX_WORDS = 4;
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

export function safeDimensionText(raw) {
  if (typeof raw === "boolean") return String(raw);
  if (typeof raw === "number") return Number.isSafeInteger(raw) ? String(raw) : null;
  if (typeof raw !== "string") return null;
  if (!SAFE_TEXT.test(raw) || LONG_DIGIT_RUN.test(raw) || looksLikeToken(raw)) return null;
  return raw.split(/\s+/).filter((word) => word !== "").length <= MAX_WORDS ? raw : null;
}

export function inRange(value) {
  return Number.isFinite(value) && Math.abs(value) <= MAX_MAGNITUDE;
}

export function shownPath(value) {
  return typeof value === "string" && SAFE_PATH.test(value) && !value.split("/").includes("..") ? value : UNSAFE_PATH;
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
