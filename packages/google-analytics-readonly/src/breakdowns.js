export const OTHER_LABEL = "(other)";
export const NOT_SET_LABEL = "(not set)";
export const TOP_N = 10;
export const MAX_LANDING_SEGMENTS = 2;
export const REDACTED_LABEL = "(redacted)";
export const MAX_LABEL_LENGTH = 80;
export const EVENT_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

const ID_SEGMENT_PATTERNS = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{12,}$/i,
  /^\d{4,}$/,
  /^[A-Za-z0-9_-]{24,}$/,
  /[@=;]/,
];

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const LABEL_PII_PATTERNS = [
  /@/,
  /=/,
  /\d{6,}/,
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  /[0-9a-f]{12,}/i,
  /[A-Za-z0-9_-]{32,}/,
];

export function sanitizeLabel(value) {
  const text = String(value ?? "")
    .replace(/[?#]\S*/g, "")
    .trim();
  if (!text) return NOT_SET_LABEL;
  const decoded = decodeSegment(text);
  if (LABEL_PII_PATTERNS.some((pattern) => pattern.test(text) || pattern.test(decoded))) return REDACTED_LABEL;
  return text.slice(0, MAX_LABEL_LENGTH);
}

export function sanitizeLandingPage(value, maxSegments = MAX_LANDING_SEGMENTS) {
  const text = String(value ?? "").trim();
  if (!text || text === NOT_SET_LABEL) return NOT_SET_LABEL;
  const path = text.split(/[?#]/)[0];
  const segments = path
    .split("/")
    .filter(Boolean)
    .slice(0, maxSegments)
    .map((segment) => (ID_SEGMENT_PATTERNS.some((pattern) => pattern.test(decodeSegment(segment))) ? ":id" : segment));
  return `/${segments.join("/")}`.slice(0, MAX_LABEL_LENGTH);
}

export const BREAKDOWNS = {
  channel: {
    label: "channel",
    noteLabel: "channels",
    dimension: "sessionDefaultChannelGroup",
    metrics: null,
    topN: null,
  },
  first_user_channel: {
    label: "first_user_channel",
    noteLabel: "first user channels",
    dimension: "firstUserDefaultChannelGroup",
    metrics: ["newUsers"],
    topN: null,
  },
  source_medium: {
    label: "source_medium",
    noteLabel: "source/medium",
    dimension: "sessionSourceMedium",
    metrics: ["sessions"],
    topN: TOP_N,
  },
  device: {
    label: "device",
    noteLabel: "devices",
    dimension: "deviceCategory",
    metrics: ["sessions"],
    topN: TOP_N,
  },
  country: {
    label: "country",
    noteLabel: "countries",
    dimension: "country",
    metrics: ["sessions"],
    topN: TOP_N,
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
