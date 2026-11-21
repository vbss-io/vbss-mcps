export const QUERY_TEXT_MODES = ["none", "redacted", "raw"];
export const MAX_REDACTED_LENGTH = 80;

export const MAX_REDACTION_INPUT = 200;
const PHONE_CHARS = new Set("0123456789 ().+-");
const MIN_PHONE_DIGITS = 7;

function hasPhoneRun(text) {
  let digits = 0;
  for (const char of text) {
    if (!PHONE_CHARS.has(char)) {
      if (digits >= MIN_PHONE_DIGITS) return true;
      digits = 0;
    } else if (char >= "0" && char <= "9") {
      digits += 1;
    }
  }
  return digits >= MIN_PHONE_DIGITS;
}

function hasPersonalData(text) {
  return text.includes("@") || /https?:\/\/|www\./i.test(text) || /\d{6}/.test(text) || hasPhoneRun(text);
}

function looksLikeId(segment) {
  if (segment.includes("@") || /\d{5}/.test(segment)) return true;
  for (const run of segment.match(/[A-Za-z0-9]{16,}/g) ?? []) {
    if (/[A-Za-z]/.test(run) && /\d/.test(run)) return true;
  }
  return false;
}

const SEGMENT_OK = /^[A-Za-z0-9._~-]{1,80}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
export const INVALID_PAGE = "(invalid page)";

function hostMatches(hostname, siteUrl) {
  if (siteUrl.startsWith("sc-domain:")) {
    const domain = siteUrl.slice("sc-domain:".length).toLowerCase();
    return hostname === domain || hostname.endsWith(`.${domain}`);
  }
  try {
    return new URL(siteUrl).hostname.toLowerCase() === hostname;
  } catch {
    return false;
  }
}

function safeSegment(raw) {
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return ":seg";
  }
  if (CONTROL.test(decoded)) return ":seg";
  if (looksLikeId(decoded)) return ":id";
  return SEGMENT_OK.test(decoded) ? decoded : ":seg";
}

export function safePageUrl(value, siteUrl) {
  let url;
  try {
    url = new URL(stripPageUrl(value));
  } catch {
    return INVALID_PAGE;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !hostMatches(url.hostname.toLowerCase(), siteUrl)) {
    return INVALID_PAGE;
  }
  const segments = url.pathname.split("/").filter(Boolean).slice(0, MAX_SITEMAP_SEGMENTS * 2).map(safeSegment);
  return `${url.protocol}//${url.host}/${segments.join("/")}`;
}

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
  const text = String(value ?? "").slice(0, MAX_REDACTION_INPUT);
  if (hasPersonalData(text)) return null;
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
