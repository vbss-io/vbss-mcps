const SHAPE = /^[A-Za-z0-9]+(?:[._:-][A-Za-z0-9]+)*$/;
const LONG_DIGIT_RUN = /\d{5,}/;
const TOKEN_RUN = /[A-Za-z0-9]{16,}/g;
const MAX_LENGTH = 48;
const MAX_DIGITS = 8;
export const MAX_MAGNITUDE = 1e15;
const DECIMAL_TEXT = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function looksLikeToken(text) {
  const runs = text.match(TOKEN_RUN) ?? [];
  return runs.some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));
}

function acceptableText(text) {
  if (text.length > MAX_LENGTH || !SHAPE.test(text) || LONG_DIGIT_RUN.test(text) || looksLikeToken(text)) return false;
  return (text.match(/\d/g) ?? []).length <= MAX_DIGITS;
}

export function safeDimensionText(raw) {
  if (typeof raw === "boolean") return String(raw);
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 && acceptableText(String(raw)) ? String(raw) : null;
  }
  return typeof raw === "string" && acceptableText(raw) ? raw : null;
}

export function inRange(value) {
  return Number.isFinite(value) && Math.abs(value) <= MAX_MAGNITUDE;
}

export function readNumber(raw) {
  if (typeof raw === "number") return inRange(raw) ? raw : Number.NaN;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  let text = null;
  try {
    text = typeof raw.toString === "function" ? raw.toString() : null;
  } catch {
    return null;
  }
  if (typeof text !== "string" || !DECIMAL_TEXT.test(text)) return null;
  const value = Number(text);
  return inRange(value) ? value : Number.NaN;
}
