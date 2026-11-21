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
export const MAX_NAME_WORDS = 4;
export const MAX_PATH_SEGMENTS = 6;
export const MAX_HOST_LENGTH = 100;
export const MAX_DECODE_ROUNDS = 3;
export const ROW_CAP = 1000;

const KNOWN_TOKENS = new Set(["(direct)", "(none)", NOT_SET_LABEL, "(other)", REDACTED_LABEL]);
const SOURCE_SIDE = /^[a-z0-9][a-z0-9._-]{0,48}$/;
const COUNTRY_VALUE = /^\p{L}[\p{L} ()'’&-]{0,48}$/u;
const NAME_WORD = /^\p{L}[\p{L}.-]{0,19}$/u;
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

export function sanitizeName(value) {
  const text = textOf(value);
  if (text === null) return REDACTED_LABEL;
  const trimmed = text.trim();
  if (!trimmed) return NOT_SET_LABEL;
  if (KNOWN_TOKENS.has(trimmed.toLowerCase())) return trimmed.toLowerCase();
  const words = trimmed.replace(VERSION_SUFFIX, "").split(/ +/);
  const valid = words.length <= MAX_NAME_WORDS && words.every((word) => NAME_WORD.test(word)) && !isTokenLike(trimmed);
  return valid ? words.join(" ") : REDACTED_LABEL;
}

export function sanitizeCountry(value) {
  const text = textOf(value);
  if (text === null) return REDACTED_LABEL;
  const trimmed = text.trim();
  if (!trimmed) return NOT_SET_LABEL;
  if (KNOWN_TOKENS.has(trimmed.toLowerCase())) return trimmed.toLowerCase();
  const words = trimmed.split(/\s+/).length;
  return COUNTRY_VALUE.test(trimmed) && words <= MAX_NAME_WORDS && !isTokenLike(trimmed) ? trimmed : REDACTED_LABEL;
}

function validHost(host) {
  if (host.length === 0 || host.length > MAX_HOST_LENGTH || isTokenLike(host)) return false;
  const labels = host.split(".");
  return labels.every((label) => HOST_LABEL.test(label)) && !/^\d+$/.test(labels[labels.length - 1]);
}

function sanitizeSegment(segment) {
  if (segment === ID_SEGMENT) return ID_SEGMENT;
  if (isTokenLike(segment) || ID_LIKE_SEGMENT.some((pattern) => pattern.test(segment))) return ID_SEGMENT;
  const lower = segment.toLowerCase();
  return PATH_SEGMENT.test(lower) && digitCount(lower) <= MAX_DIGITS_PER_VALUE ? lower : ID_SEGMENT;
}

function cleanPath(path) {
  const segments = path
    .split("/")
    .filter(Boolean)
    .slice(0, MAX_PATH_SEGMENTS)
    .map(sanitizeSegment);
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

function dimension(sanitizer, empty) {
  return (value) => {
    if (value === null || value === undefined) return { value: empty, invalid: false };
    const result = sanitizer(value);
    return { value: result, invalid: typeof value !== "string" };
  };
}

const RULES = new Map(
  [
    ["totalsessioncount", "sessions", numeric(COUNT)],
    ["totalbotsessioncount", "botSessions", numeric(COUNT)],
    ["distinctusercount", "users", numeric(COUNT)],
    ["distantusercount", "users", numeric(COUNT)],
    ["pagespersessionpercentage", "pagesPerSession", numeric(PAGES)],
    ["sessionscount", "sessionsCount", numeric(COUNT)],
    ["sessionswithmetricpercentage", "sessionsWithMetric", numeric(PERCENT)],
    ["subtotal", "subTotal", numeric(COUNT)],
    ["averagescrolldepth", "scrollDepth", numeric(PERCENT)],
    ["totaltime", "totalTime", numeric(COUNT)],
    ["activetime", "activeTime", numeric(COUNT)],
    ["visitscount", "visits", numeric(COUNT)],
    ["device", "device", dimension(sanitizeDevice, UNKNOWN_DEVICE)],
    ["os", "os", dimension(sanitizeName, NOT_SET_LABEL)],
    ["browser", "browser", dimension(sanitizeName, NOT_SET_LABEL)],
    ["country", "country", dimension(sanitizeCountry, NOT_SET_LABEL)],
    ["country/region", "country", dimension(sanitizeCountry, NOT_SET_LABEL)],
    ["countryregion", "country", dimension(sanitizeCountry, NOT_SET_LABEL)],
    ["source", "source", dimension(sanitizeSourceSide, NOT_SET_LABEL)],
    ["medium", "medium", dimension(sanitizeSourceSide, NOT_SET_LABEL)],
    ["campaign", "campaign", dimension(sanitizeSourceSide, NOT_SET_LABEL)],
    ["channel", "channel", dimension(sanitizeChannel, NOT_SET_LABEL)],
    ["url", "url", dimension(sanitizeUrl, NOT_SET_LABEL)],
    ["referrerurl", "url", dimension(sanitizeUrl, NOT_SET_LABEL)],
  ].map(([key, group, apply]) => [key, { group, apply }])
);

const KEY_SHAPE = /^[A-Za-z/]{1,40}$/;
const TITLE_KEY = /title/i;

export function sanitizeRow(row) {
  if (!isRecord(row)) return null;
  const output = {};
  const seen = new Set();
  let droppedFields = 0;
  let invalidFields = 0;
  for (const [key, value] of Object.entries(row)) {
    if (TITLE_KEY.test(key)) continue;
    const rule = KEY_SHAPE.test(key) ? RULES.get(key.toLowerCase()) : undefined;
    if (rule === undefined) {
      droppedFields += 1;
      continue;
    }
    if (seen.has(rule.group)) return null;
    seen.add(rule.group);
    const result = rule.apply(value);
    if (result.invalid) invalidFields += 1;
    output[key] = result.value;
  }
  return { row: output, droppedFields, invalidFields };
}
