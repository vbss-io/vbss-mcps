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

export const DEVICES = ["DESKTOP", "MOBILE", "TABLET"];
export const PERMISSION_LEVELS = ["siteOwner", "siteFullUser", "siteRestrictedUser", "siteUnverifiedUser"];
export const SITEMAP_CONTENT_TYPES = ["web", "image", "video", "news", "mobile", "androidApp", "iosApp", "patternSitemap", "unspecified"];
export const INVALID = "(invalid)";
export const MAX_SITEMAP_SEGMENTS = 8;

const COUNTRY = /^[a-z]{3}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,80}$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDay(value) {
  const match = DAY.exec(String(value ?? ""));
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === match[0];
}

export function safeDay(value, fallback = INVALID) {
  return isIsoDay(value) ? value : fallback;
}

export function safeCountry(value, fallback = "other") {
  return COUNTRY.test(String(value ?? "")) ? value : fallback;
}

export function safeDevice(value, fallback = "other") {
  return DEVICES.includes(value) ? value : fallback;
}

export function safePermissionLevel(value) {
  return PERMISSION_LEVELS.includes(value) ? value : INVALID;
}

export function safeContentType(value) {
  return SITEMAP_CONTENT_TYPES.includes(value) ? value : "other";
}

export function safeSitemapPath(value) {
  const segments = pagePath(value).split("/").filter(Boolean).slice(0, MAX_SITEMAP_SEGMENTS);
  return `/${segments.map((segment) => (SEGMENT.test(segment) ? segment : ":seg")).join("/")}`;
}
