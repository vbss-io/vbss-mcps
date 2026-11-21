import { BROWSERS, COUNTRIES, OPERATING_SYSTEMS, OTHER_NAME } from "./names.js";
import { isRecord, toNumber } from "./util.js";

export const REDACTED_LABEL = "(redacted)";
export const NOT_SET_LABEL = "(not set)";
export const INVALID_URL = "(invalid url)";
export const OTHER_VALUE = "other";
export const UNKNOWN_DEVICE = "Unknown";
export const MAX_COUNT = 1e12;
export const MAX_PAGES_PER_SESSION = 1000;
export const MAX_PERCENT = 100;
export const MAX_DIGITS_PER_VALUE = 4;
export const MAX_HOST_DIGITS = 8;
export const MAX_PATH_DIGITS = 8;
export const MAX_HOST_DIGIT_RUN = 4;
export const MAX_PATH_SEGMENTS = 6;
export const MAX_HOST_LENGTH = 100;
export const MAX_DECODE_ROUNDS = 3;
export const ROW_CAP = 1000;

const KNOWN_TOKENS = new Set(["(direct)", "(none)", NOT_SET_LABEL, "(other)", REDACTED_LABEL]);
const SOURCE_SIDE = /^[a-z0-9][a-z0-9._-]{0,48}$/;
const VERSION_SUFFIX = /\s+v?\d{1,4}(\.\d{1,4}){0,3}$/i;
const CONTROL = new RegExp("[\x00-\x1f\x7f-\x9f" + String.fromCharCode(0x2028, 0x2029) + "]");
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PATH_SEGMENT = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ID_SEGMENT = ":id";
const ID_LIKE_SEGMENT = [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, /^[0-9a-f]{12,}$/i];

export const DEVICES = ["PC", "Mobile", "Tablet", "Email", UNKNOWN_DEVICE];
export const DEVICE_VALUES = new Set([...DEVICES, OTHER_VALUE]);
const CHANNELS = [
  "Direct",
  "Organic Search",
  "Paid Search",
  "Organic Social",
  "Paid Social",
  "Social",
  "Email",
  "Affiliates",
  "Referral",
  "Display",
  "Video",
  "Organic Video",
  "Paid Video",
  "Shopping",
  "Organic Shopping",
  "Paid Shopping",
  "Cross-network",
  "Audio",
  "SMS",
  "Mobile Push Notifications",
  "Paid Other",
  "Unassigned",
  "Unknown",
  NOT_SET_LABEL,
];

function normalizeInput(value) {
  let text = value.normalize("NFKC");
  for (let round = 0; round < MAX_DECODE_ROUNDS && text.includes("%"); round++) {
    let decoded;
    try {
      decoded = decodeURIComponent(text);
    } catch {
      return null;
    }
    if (decoded === text) break;
    text = decoded.normalize("NFKC");
  }
  return text.includes("%") || CONTROL.test(text) ? null : text;
}

function digitCount(text) {
  return (text.match(/\d/g) ?? []).length;
}

function isTokenLike(text) {
  return (text.match(/[A-Za-z0-9_-]{16,}/g) ?? []).some(
    (run) => (/[A-Za-z]/.test(run) && /\d/.test(run)) || (/[a-z]/.test(run) && /[A-Z]/.test(run))
  );
}

function fixedList(allowed, empty) {
  const canonical = new Map(allowed.map((item) => [item.toLowerCase(), item]));
  return (value) => {
    if (typeof value !== "string") return OTHER_VALUE;
    const text = normalizeInput(value);
    if (text === null) return OTHER_VALUE;
    const trimmed = text.trim();
    if (!trimmed) return empty;
    return canonical.get(trimmed.toLowerCase()) ?? OTHER_VALUE;
  };
}

export const sanitizeDevice = fixedList(DEVICES, UNKNOWN_DEVICE);
export const sanitizeChannel = fixedList(CHANNELS, NOT_SET_LABEL);

function textOf(value) {
  return typeof value === "string" ? normalizeInput(value) : null;
}

export function sanitizeSourceSide(value) {
  const text = textOf(value);
  if (text === null) return REDACTED_LABEL;
  const trimmed = text.trim();
  if (!trimmed) return NOT_SET_LABEL;
  if (isTokenLike(trimmed)) return REDACTED_LABEL;
  const lower = trimmed.toLowerCase();
  if (KNOWN_TOKENS.has(lower)) return lower;
  return SOURCE_SIDE.test(lower) && digitCount(lower) <= MAX_DIGITS_PER_VALUE ? lower : REDACTED_LABEL;
}

function nameKey(text) {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function closedNames(allowed, { stripVersion }) {
  const canonical = new Map(allowed.map((item) => [nameKey(item), item]));
  return (value) => {
    const text = textOf(value);
    if (text === null) return OTHER_NAME;
    const key = nameKey(stripVersion ? text.trim().replace(VERSION_SUFFIX, "") : text);
    if (!key) return NOT_SET_LABEL;
    if (key === NOT_SET_LABEL) return NOT_SET_LABEL;
    return canonical.get(key) ?? OTHER_NAME;
  };
}

export const sanitizeBrowser = closedNames(BROWSERS, { stripVersion: true });
export const sanitizeOs = closedNames(OPERATING_SYSTEMS, { stripVersion: true });
export const sanitizeCountry = closedNames(COUNTRIES, { stripVersion: false });

function validHost(host) {
  if (host.length === 0 || host.length > MAX_HOST_LENGTH || isTokenLike(host)) return false;
  if (new RegExp(`\\d{${MAX_HOST_DIGIT_RUN + 1}}`).test(host) || digitCount(host) > MAX_HOST_DIGITS) return false;
  const labels = host.split(".");
  return labels.every((label) => HOST_LABEL.test(label) && !/^\d+$/.test(label));
}

function sanitizeSegment(segment) {
  if (segment === ID_SEGMENT) return ID_SEGMENT;
  if (isTokenLike(segment) || ID_LIKE_SEGMENT.some((pattern) => pattern.test(segment))) return ID_SEGMENT;
  const lower = segment.toLowerCase();
  return PATH_SEGMENT.test(lower) && digitCount(lower) <= MAX_DIGITS_PER_VALUE ? lower : ID_SEGMENT;
}

function cleanPath(path) {
  let digits = 0;
  const segments = path
    .split("/")
    .filter(Boolean)
    .slice(0, MAX_PATH_SEGMENTS)
    .map(sanitizeSegment)
    .map((segment) => {
      const count = digitCount(segment);
      if (digits + count > MAX_PATH_DIGITS) return ID_SEGMENT;
      digits += count;
      return segment;
    });
  return segments.length === 0 ? "" : `/${segments.join("/")}`;
}

function splitOrigin(rest) {
  const slash = rest.indexOf("/");
  const authority = slash === -1 ? rest : rest.slice(0, slash);
  const path = slash === -1 ? "" : rest.slice(slash);
  const portMatch = /^(.*):(\d{1,5})$/.exec(authority);
  const host = (portMatch ? portMatch[1] : authority).toLowerCase();
  const port = portMatch ? Number(portMatch[2]) : null;
  if (!validHost(host) || (port !== null && port > 65535)) return null;
  return { origin: port === null ? host : `${host}:${port}`, path };
}

export function sanitizeUrl(value) {
  if (typeof value !== "string") return INVALID_URL;
  const decoded = normalizeInput(value.split(/[?#]/)[0]);
  if (decoded === null) return INVALID_URL;
  const text = decoded.split(/[?#]/)[0].trim();
  if (text === "") return NOT_SET_LABEL;
  if (text === NOT_SET_LABEL || text === INVALID_URL) return text;
  if (/\s/.test(text)) return INVALID_URL;
  if (text.startsWith("/") && !text.startsWith("//")) return cleanPath(text) || "/";
  const scheme = /^(https?):\/\//i.exec(text);
  const rest = scheme ? text.slice(scheme[0].length) : text;
  const parts = splitOrigin(rest);
  if (parts === null) return INVALID_URL;
  const prefix = scheme ? `${scheme[1].toLowerCase()}://` : "";
  const path = cleanPath(parts.path);
  const trailing = path === "" && parts.path.startsWith("/") ? "/" : "";
  return `${prefix}${parts.origin}${path}${trailing}`;
}

const COUNT = { max: MAX_COUNT };
const PAGES = { max: MAX_PAGES_PER_SESSION };
const PERCENT = { max: MAX_PERCENT };

function numeric({ max }) {
  return (value) => {
    if (value === null || value === undefined) return { value: null, invalid: false };
    const number = toNumber(value);
    if (number === null || number < 0 || number > max) return { value: null, invalid: true };
    return { value: number, invalid: false };
  };
}

function dimension(sanitizer, { device = false } = {}) {
  return (value) => {
    if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
      return { value: null, invalid: false };
    }
    if (typeof value !== "string") return { reject: true };
    const sanitized = sanitizer(value);
    const remapped = device && sanitized === OTHER_VALUE && value.trim().toLowerCase() !== OTHER_VALUE;
    return { value: sanitized, invalid: false, remapped };
  };
}

const DIMENSION_RULES = new Map(
  [
    ["device", "device", sanitizeDevice],
    ["os", "os", sanitizeOs],
    ["browser", "browser", sanitizeBrowser],
    ["country", "country", sanitizeCountry],
    ["country/region", "country", sanitizeCountry],
    ["countryregion", "country", sanitizeCountry],
    ["source", "source", sanitizeSourceSide],
    ["medium", "medium", sanitizeSourceSide],
    ["campaign", "campaign", sanitizeSourceSide],
    ["channel", "channel", sanitizeChannel],
    ["url", "url", sanitizeUrl],
    ["referrerurl", "url", sanitizeUrl],
  ].map(([key, group, sanitizer]) => [key, { group, apply: dimension(sanitizer, { device: group === "device" }) }])
);

const RULES = new Map([
  ...DIMENSION_RULES,
  ...[
    ["totalsessioncount", "sessions", numeric(COUNT)],
    ["totalbotsessioncount", "botSessions", numeric(COUNT)],
    ["distinctusercount", "users", numeric(COUNT)],
    ["distantusercount", "distantUsers", numeric(COUNT)],
    ["pagespersessionpercentage", "pagesPerSession", numeric(PAGES)],
    ["sessionscount", "sessionsCount", numeric(COUNT)],
    ["sessionswithmetricpercentage", "sessionsWithMetric", numeric(PERCENT)],
    ["subtotal", "subTotal", numeric(COUNT)],
    ["averagescrolldepth", "scrollDepth", numeric(PERCENT)],
    ["totaltime", "totalTime", numeric(COUNT)],
    ["activetime", "activeTime", numeric(COUNT)],
    ["visitscount", "visits", numeric(COUNT)],
  ].map(([key, group, apply]) => [key, { group, apply, numeric: true }]),
]);

const KEY_SHAPE = /^[A-Za-z/]{1,40}$/;
const TITLE_KEY = /title/i;
const LABEL_KEY = "name";
const LABEL_GROUP = "label";
const DROPPED_LABEL = { group: LABEL_GROUP, drop: true };
const BLOCK_LABELS = new Map([
  ["Browser", "browser"],
  ["Device", "device"],
  ["OS", "os"],
  ["Country", "country"],
  ["ReferrerUrl", "url"],
  ["PopularPages", "url"],
]);

function asLabel(rule) {
  return rule === undefined ? null : { group: LABEL_GROUP, apply: rule.apply };
}

export function labelRuleFor(metric, dimensions) {
  if (metric === "PageTitle") return DROPPED_LABEL;
  const byBlock = BLOCK_LABELS.get(metric);
  if (byBlock !== undefined) return asLabel(DIMENSION_RULES.get(byBlock));
  return Array.isArray(dimensions) && dimensions.length === 1 ? asLabel(DIMENSION_RULES.get(String(dimensions[0]).toLowerCase())) : null;
}

function numericLike(value) {
  return typeof value === "number" || (typeof value === "string" && toNumber(value) !== null);
}

export function sanitizeRow(row, labelRule = null) {
  if (!isRecord(row)) return null;
  const output = {};
  const seen = new Set();
  let droppedFields = 0;
  let invalidFields = 0;
  let recognizedNumeric = 0;
  let unknownNumeric = 0;
  let deviceLabels = 0;
  for (const [key, value] of Object.entries(row)) {
    if (TITLE_KEY.test(key)) continue;
    const lower = key.toLowerCase();
    const rule = KEY_SHAPE.test(key) ? (lower === LABEL_KEY ? labelRule : RULES.get(lower)) : null;
    if (rule === null || rule === undefined) {
      droppedFields += 1;
      if (numericLike(value)) unknownNumeric += 1;
      continue;
    }
    if (rule.drop) continue;
    if (seen.has(rule.group)) return null;
    seen.add(rule.group);
    const result = rule.apply(value);
    if (result.reject) return null;
    if (result.invalid) invalidFields += 1;
    if (result.remapped) deviceLabels += 1;
    if (rule.numeric) recognizedNumeric += 1;
    output[key] = result.value;
  }
  return { row: output, droppedFields, invalidFields, recognizedNumeric, unknownNumeric, deviceLabels };
}
