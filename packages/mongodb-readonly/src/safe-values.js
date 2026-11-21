const SAFE_TEXT = /^[A-Za-z0-9][A-Za-z0-9 ._:/()+-]{0,63}$/;
const LONG_DIGIT_RUN = /\d{7,}/;
const TOKEN_RUN = /[A-Za-z0-9]{24,}/g;
const MAX_WORDS = 4;
export const MAX_MAGNITUDE = 1e15;
const DECIMAL_TEXT = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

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

export function readNumber(raw) {
  if (typeof raw === "number") return inRange(raw) ? raw : Number.NaN;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const text = typeof raw.toString === "function" ? raw.toString() : null;
  if (typeof text !== "string" || !DECIMAL_TEXT.test(text)) return null;
  const value = Number(text);
  return inRange(value) ? value : Number.NaN;
}
