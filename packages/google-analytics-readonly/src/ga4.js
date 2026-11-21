import { isSafeEventName, MAX_PATH_SEGMENTS, REDACTED_LABEL, sanitizeAudience, sanitizeChannel, sanitizeCountry, sanitizeDevice, sanitizeLabel, sanitizeLandingPage } from "./breakdowns.js";
import { formatDay, parseRange } from "./dates.js";
import { InputError } from "./util.js";

export const ALLOWED_METRICS = [
  "activeUsers",
  "newUsers",
  "sessions",
  "engagedSessions",
  "screenPageViews",
  "keyEvents",
  "conversions",
  "totalRevenue",
  "purchaseRevenue",
  "transactions",
  "engagementRate",
  "averageSessionDuration",
  "eventCount",
  "sessionKeyEventRate",
  "userKeyEventRate",
];

export const ALLOWED_DIMENSIONS = [
  "date",
  "month",
  "sessionDefaultChannelGroup",
  "sessionSource",
  "deviceCategory",
  "country",
  "pagePath",
  "landingPage",
  "eventName",
  "sessionMedium",
  "sessionSourceMedium",
  "firstUserDefaultChannelGroup",
  "newVsReturning",
];

export const MAX_METRICS = 10;
export const MAX_DIMENSIONS = 4;

const FREE_TEXT_DIMENSIONS = {
  date: (value) => (/^\d{8}$/.test(value) ? value : REDACTED_LABEL),
  month: (value) => (/^\d{2}$/.test(value) ? value : REDACTED_LABEL),
  sessionSource: sanitizeLabel,
  sessionMedium: sanitizeLabel,
  sessionSourceMedium: sanitizeLabel,
  firstUserDefaultChannelGroup: sanitizeChannel,
  sessionDefaultChannelGroup: sanitizeChannel,
  deviceCategory: sanitizeDevice,
  country: sanitizeCountry,
  newVsReturning: sanitizeAudience,
  eventName: (value) => (isSafeEventName(value) ? value : REDACTED_LABEL),
  landingPage: (value) => sanitizeLandingPage(value, MAX_PATH_SEGMENTS),
  pagePath: (value) => sanitizeLandingPage(value, MAX_PATH_SEGMENTS),
};

function safeDimensionValue(name, value) {
  const sanitize = FREE_TEXT_DIMENSIONS[name];
  return sanitize ? sanitize(value) : value;
}
export const DEFAULT_ROW_LIMIT = 1000;
export const MAX_ROW_LIMIT = 10000;
export const PAGE_SIZE = 2500;
export const MAX_PAGES = 4;
export const REALTIME_WINDOW_MINUTES = 30;

const API_BASE = "https://analyticsdata.googleapis.com/v1beta";

export function describeProperties(config) {
  return config.properties.map((property) => `${property.id} (${property.project})`).join(", ");
}

export function resolveProperty(config, reference) {
  const text = String(reference ?? "")
    .trim()
    .replace(/^properties\//, "");
  const found = config.properties.find(
    (property) => property.id === text || property.project.toLowerCase() === text.toLowerCase()
  );
  if (!found) {
    throw new InputError(`Property "${reference}" is not allowed. Allowed properties: ${describeProperties(config)}`);
  }
  return found;
}

export function validateNames(values, allowed, label, { min, max }) {
  if (!Array.isArray(values)) {
    throw new InputError(`${label}s must be an array`);
  }
  if (values.length < min) {
    throw new InputError(`At least ${min} ${label} is required`);
  }
  if (values.length > max) {
    throw new InputError(`At most ${max} ${label}s are allowed`);
  }
  const names = [];
  for (const value of values) {
    const name = String(value).trim();
    if (!allowed.includes(name)) {
      throw new InputError(`${label} "${name}" is not allowed. Allowed ${label}s: ${allowed.join(", ")}`);
    }
    if (names.includes(name)) {
      throw new InputError(`${label} "${name}" is listed more than once`);
    }
    names.push(name);
  }
  return names;
}

export function resolveLimit(value) {
  if (value === undefined || value === null) return DEFAULT_ROW_LIMIT;
  if (!Number.isInteger(value) || value < 1) {
    throw new InputError("limit must be a positive integer");
  }
  return Math.min(value, MAX_ROW_LIMIT);
}

function numberOf(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function quotaOf(data) {
  const daily = data?.propertyQuota?.tokensPerDay;
  return { consumed: numberOf(daily?.consumed), remaining: numberOf(daily?.remaining) };
}

function addQuota(total, quota) {
  return {
    consumed: quota.consumed === null ? total.consumed : (total.consumed ?? 0) + quota.consumed,
    remaining: quota.remaining ?? total.remaining,
  };
}

export async function fetchReportRows(client, propertyId, { from, to, metrics, dimensions, limit, dimensionFilter }) {
  const url = `${API_BASE}/properties/${propertyId}:runReport`;
  const rows = [];
  const notes = [];
  const flags = { thresholded: false, sampled: false, otherRow: false };
  let quota = { consumed: null, remaining: null };
  let total = null;
  let offset = 0;
  let pages = 0;
  while (rows.length < limit && pages < MAX_PAGES) {
    const pageSize = Math.min(PAGE_SIZE, limit - rows.length);
    const data = await client.request("POST", url, {
      dateRanges: [{ startDate: from, endDate: to }],
      metrics: metrics.map((name) => ({ name })),
      dimensions: dimensions.map((name) => ({ name })),
      ...(dimensionFilter ? { dimensionFilter } : {}),
      limit: pageSize,
      offset,
      keepEmptyRows: false,
      returnPropertyQuota: true,
    });
    pages += 1;
    quota = addQuota(quota, quotaOf(data));
    const batch = (data.rows ?? []).slice(0, pageSize);
    total = numberOf(data.rowCount) ?? total ?? batch.length;
    if (pages === 1) {
      if (data.metadata?.dataLossFromOtherRow) {
        flags.otherRow = true;
        notes.push("Some rows were grouped into an (other) row by Google Analytics due to cardinality limits");
      }
      if ((data.metadata?.samplingMetadatas ?? []).length > 0) {
        flags.sampled = true;
        notes.push("The report was sampled by Google Analytics, values are estimates");
      }
      if (data.metadata?.subjectToThresholding) {
        flags.thresholded = true;
        notes.push("The report is subject to Google Analytics thresholding, rows with few users may be withheld");
      }
    }
    for (const row of batch) {
      rows.push({
        dimensions: dimensions.map((_, index) => row.dimensionValues?.[index]?.value ?? ""),
        metrics: metrics.map((_, index) => numberOf(row.metricValues?.[index]?.value)),
      });
    }
    offset += batch.length;
    if (batch.length < pageSize || rows.length >= total) break;
  }
  if (rows.length < (total ?? 0)) {
    notes.push(`Results truncated at ${rows.length} of ${total} rows, narrow the query or raise limit (max ${MAX_ROW_LIMIT})`);
  }
  return { rows, total: total ?? rows.length, pages, truncated: rows.length < (total ?? 0), notes, flags, quota };
}

export async function fetchRealtimeActiveUsers(client, propertyId) {
  const data = await client.request("POST", `${API_BASE}/properties/${propertyId}:runRealtimeReport`, {
    metrics: [{ name: "activeUsers" }],
    minuteRanges: [{ name: "last30", startMinutesAgo: REALTIME_WINDOW_MINUTES - 1, endMinutesAgo: 0 }],
    returnPropertyQuota: true,
  });
  const first = data.rows?.[0]?.metricValues?.[0]?.value;
  const hasAnswer = Array.isArray(data.rows) || data.rowCount === 0;
  return {
    activeUsers: data.rows?.length ? numberOf(first) : hasAnswer ? 0 : null,
    windowMinutes: REALTIME_WINDOW_MINUTES,
    quota: quotaOf(data),
  };
}

export async function runReport(ctx, args) {
  const property = resolveProperty(ctx.config, args.property);
  const { fromDate, toDate } = parseRange(args.from, args.to);
  const metrics = validateNames(args.metrics, ALLOWED_METRICS, "metric", { min: 1, max: MAX_METRICS });
  const dimensions = validateNames(args.dimensions ?? [], ALLOWED_DIMENSIONS, "dimension", {
    min: 0,
    max: MAX_DIMENSIONS,
  });
  const limit = resolveLimit(args.limit);
  const from = formatDay(fromDate);
  const to = formatDay(toDate);
  const result = await fetchReportRows(ctx.client, property.id, { from, to, metrics, dimensions, limit });
  return {
    property: { id: property.id, project: property.project },
    from,
    to,
    metrics,
    dimensions,
    totalRows: result.total,
    returnedRows: result.rows.length,
    truncated: result.truncated,
    notes: result.notes,
    rows: result.rows.map((row) => ({
      ...Object.fromEntries(dimensions.map((name, index) => [name, safeDimensionValue(name, row.dimensions[index])])),
      ...Object.fromEntries(metrics.map((name, index) => [name, row.metrics[index]])),
    })),
  };
}
