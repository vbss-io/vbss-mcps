export const QUERY_TEXT_MODES = ["none", "redacted", "raw"];
export const MAX_REDACTED_LENGTH = 80;

const QUERY_HITS = [/[^\s@]+@[^\s@]+\.[^\s@]+/, /https?:\/\/|www\./i, /\d{6,}/, /\+?\d[\d\s().-]{6,}\d/];

export function stripPageUrl(value) {
  const text = String(value ?? "");
  const cut = text.search(/[?#]/);
  return cut === -1 ? text : text.slice(0, cut);
}

export function pagePath(value) {
  const stripped = stripPageUrl(value);
  try {
    return new URL(stripped).pathname;
  } catch {
    return stripped;
  }
}

export function redactQuery(value) {
  const text = String(value ?? "");
  if (QUERY_HITS.some((pattern) => pattern.test(text))) return null;
  return text.slice(0, MAX_REDACTED_LENGTH);
}

export function resolveQueryTextMode(value, allowRaw) {
  const mode = value === undefined || value === null ? "none" : String(value);
  if (!QUERY_TEXT_MODES.includes(mode)) {
    throw new Error(`queryText must be one of ${QUERY_TEXT_MODES.join(", ")}`);
  }
  if (mode === "raw" && !allowRaw) {
    throw new Error("queryText raw is disabled: the operator must set GSC_ALLOW_RAW_QUERIES=1");
  }
  return mode;
}
