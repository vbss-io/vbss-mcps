export const OTHER_LABEL = "(other)";
export const NOT_SET_LABEL = "(not set)";
export const REDACTED_LABEL = "(redacted)";
export const TOP_N = 10;
export const MAX_LANDING_SEGMENTS = 2;
export const MAX_PATH_SEGMENTS = 6;
export const MAX_LABEL_LENGTH = 80;
export const MAX_DECODE_ROUNDS = 3;
export const MAX_DIGITS_PER_VALUE = 4;
export const EVENT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

const KNOWN_TOKENS = new Set(["(direct)", "(none)", "(not set)", "(other)", "(data not available)"]);
const SOURCE_SIDE = /^[a-z0-9][a-z0-9._-]{0,48}$/;
const ENUM_VALUE = /^\p{L}[\p{L} .()'’&-]{0,48}$/u;
const PATH_SEGMENT = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ID_LIKE_SEGMENT = [/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, /^[0-9a-f]{12,}$/i];

function normalizeInput(value) {
  let text = String(value ?? "").normalize("NFKC");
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
  return text.includes("%") ? null : text;
}

function digitCount(text) {
  return (text.match(/\d/g) ?? []).length;
}

function isTokenLike(text) {
  return (text.match(/[A-Za-z0-9_-]{16,}/g) ?? []).some(
    (run) => (/[A-Za-z]/.test(run) && /\d/.test(run)) || (/[a-z]/.test(run) && /[A-Z]/.test(run))
  );
}

export function isSafeEventName(value) {
  return typeof value === "string" && EVENT_NAME_PATTERN.test(value) && !/\d{5,}/.test(value);
}

function sourceSideOk(side) {
  return KNOWN_TOKENS.has(side) || (SOURCE_SIDE.test(side) && digitCount(side) <= MAX_DIGITS_PER_VALUE);
}

export function sanitizeLabel(value) {
  const text = normalizeInput(value);
  if (text === null) return REDACTED_LABEL;
  const trimmed = text.trim();
  if (!trimmed) return NOT_SET_LABEL;
  if (isTokenLike(trimmed)) return REDACTED_LABEL;
  const sides = trimmed.toLowerCase().split(" / ");
  if (sides.length > 2 || !sides.every(sourceSideOk)) return REDACTED_LABEL;
  return sides.join(" / ");
}

export function sanitizeEnum(value) {
  const text = normalizeInput(value);
  if (text === null) return REDACTED_LABEL;
  const trimmed = text.trim();
  if (!trimmed) return NOT_SET_LABEL;
  if (KNOWN_TOKENS.has(trimmed.toLowerCase())) return trimmed.toLowerCase();
  return ENUM_VALUE.test(trimmed) && !isTokenLike(trimmed) ? trimmed : REDACTED_LABEL;
}

function sanitizeSegment(segment) {
  if (isTokenLike(segment) || ID_LIKE_SEGMENT.some((pattern) => pattern.test(segment))) return ":id";
  const lower = segment.toLowerCase();
  return PATH_SEGMENT.test(lower) && digitCount(lower) <= MAX_DIGITS_PER_VALUE ? lower : ":id";
}

export function sanitizeLandingPage(value, maxSegments = MAX_LANDING_SEGMENTS) {
  const raw = String(value ?? "").trim();
  if (!raw || raw === NOT_SET_LABEL) return NOT_SET_LABEL;
  const text = normalizeInput(raw);
  if (text === null) return "/:id";
  const segments = text
    .split(/[?#]/)[0]
    .split("/")
    .filter(Boolean)
    .slice(0, maxSegments)
    .map(sanitizeSegment);
  return `/${segments.join("/")}`.slice(0, MAX_LABEL_LENGTH);
}

export const BREAKDOWNS = {
  channel: {
    label: "channel",
    noteLabel: "channels",
    dimension: "sessionDefaultChannelGroup",
    metrics: null,
    topN: null,
    normalize: sanitizeEnum,
  },
  first_user_channel: {
    label: "first_user_channel",
    noteLabel: "first user channels",
    dimension: "firstUserDefaultChannelGroup",
    metrics: ["newUsers"],
    topN: null,
    normalize: sanitizeEnum,
  },
  source_medium: {
    label: "source_medium",
    noteLabel: "source/medium",
    dimension: "sessionSourceMedium",
    metrics: ["sessions"],
    topN: TOP_N,
    normalize: sanitizeLabel,
  },
  device: {
    label: "device",
    noteLabel: "devices",
    dimension: "deviceCategory",
    metrics: ["sessions"],
    topN: TOP_N,
    normalize: sanitizeEnum,
  },
  country: {
    label: "country",
    noteLabel: "countries",
    dimension: "country",
    metrics: ["sessions"],
    topN: TOP_N,
    normalize: sanitizeEnum,
  },
  landing_page: {
    label: "landing_page",
    noteLabel: "landing pages",
    dimension: "landingPage",
    metrics: ["sessions"],
    topN: TOP_N,
    normalize: sanitizeLandingPage,
  },
  new_vs_returning: {
    label: "audience",
    noteLabel: "new vs returning",
    dimension: "newVsReturning",
    metrics: ["activeUsers", "sessions"],
    topN: null,
    normalize: sanitizeEnum,
  },
};

export const BREAKDOWN_KEYS = Object.keys(BREAKDOWNS);

const ALIASES = {
  channel: "channel",
  channels: "channel",
  firstuserchannel: "first_user_channel",
  sourcemedium: "source_medium",
  source: "source_medium",
  device: "device",
  country: "country",
  landing: "landing_page",
  landingpage: "landing_page",
  newvsreturning: "new_vs_returning",
};

export function parseDimensionList(value) {
  const entries = String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const keys = new Set();
  for (const entry of entries) {
    const key = ALIASES[entry.toLowerCase().replace(/[_\s-]/g, "")];
    if (!key) {
      throw new Error(
        `GA4_SNAPSHOT_DIMENSIONS entry "${entry}" is not supported. Supported: ${BREAKDOWN_KEYS.join(", ")}`
      );
    }
    keys.add(key);
  }
  return BREAKDOWN_KEYS.filter((key) => keys.has(key));
}
