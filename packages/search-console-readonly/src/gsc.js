import { normalizeSiteUrl, settingsOf, SEARCH_TYPES } from "./config.js";
import { addDays, formatDay, parseRange } from "./dates.js";
import { INVALID, isIsoDay, redactQuery, resolveQueryTextMode, safeCountry, safeDay, safeDevice, safePageUrl } from "./pii.js";
import { countOf, positionOf, ratioOf } from "./util.js";

export const ALLOWED_DIMENSIONS = ["query", "page", "date", "country", "device"];
export const DATA_STATES = ["final", "all"];
export const AGGREGATION_TYPES = ["auto", "byPage", "byProperty", "byNewsShowcasePanel"];
export const MAX_DIMENSIONS = 5;
export const DEFAULT_ROW_LIMIT = 1000;
export const MAX_ROW_LIMIT = 10000;
export const PAGE_SIZE = 2500;
export const MAX_PAGES = 4;
export const LAG_DAYS = 3;
export const BULK_PAGE_SIZE = 25000;
export const BULK_MAX_PAGES = 2;
export const BULK_LIMIT = BULK_PAGE_SIZE * BULK_MAX_PAGES;

export const API_BASE = "https://www.googleapis.com/webmasters/v3";

export function siteUrlPath(siteUrl) {
  return `${API_BASE}/sites/${encodeURIComponent(siteUrl)}`;
}

export function describeSites(config) {
  return config.sites.map((site) => `${site.siteUrl} (${site.project})`).join(", ");
}

export function resolveSite(config, reference) {
  const text = String(reference ?? "").trim();
  const normalized = normalizeSiteUrl(text);
  const found = config.sites.find(
    (site) => site.siteUrl === normalized || site.project.toLowerCase() === text.toLowerCase()
  );
  if (!found) {
    throw new Error(`Site "${reference}" is not allowed. Allowed sites: ${describeSites(config)}`);
  }
  return found;
}

export function validateDimensions(values) {
  if (!Array.isArray(values)) {
    throw new Error("dimensions must be an array");
  }
  if (values.length > MAX_DIMENSIONS) {
    throw new Error(`At most ${MAX_DIMENSIONS} dimensions are allowed`);
  }
  const names = [];
  for (const value of values) {
    const name = String(value).trim();
    if (!ALLOWED_DIMENSIONS.includes(name)) {
      throw new Error(`dimension "${name}" is not allowed. Allowed dimensions: ${ALLOWED_DIMENSIONS.join(", ")}`);
    }
    if (names.includes(name)) {
      throw new Error(`dimension "${name}" is listed more than once`);
    }
    names.push(name);
  }
  return names;
}

export function resolveRowLimit(value) {
  if (value === undefined || value === null) return DEFAULT_ROW_LIMIT;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error("rowLimit must be a positive integer");
  }
  return Math.min(value, MAX_ROW_LIMIT);
}

export function resolveChoice(value, allowed, label) {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!allowed.includes(text)) {
    throw new Error(`${label} must be one of ${allowed.join(", ")}`);
  }
  return text;
}

function requestBody({ from, to, dimensions, rowLimit, startRow, type, dataState, aggregationType, filters }) {
  const body = { startDate: from, endDate: to, dimensions, rowLimit, startRow };
  if (type) body.type = type;
  if (dataState) body.dataState = dataState;
  if (aggregationType) body.aggregationType = aggregationType;
  if (filters && filters.length > 0) body.dimensionFilterGroups = [{ groupType: "and", filters }];
  return body;
}

export async function fetchSearchRows(
  client,
  siteUrl,
  { from, to, dimensions, limit, type, dataState, aggregationType, filters, pageSize = PAGE_SIZE, maxPages = MAX_PAGES, maxLimit = MAX_ROW_LIMIT }
) {
  const url = `${siteUrlPath(siteUrl)}/searchAnalytics/query`;
  const rows = [];
  let startRow = 0;
  let pages = 0;
  let lastPageFull = false;
  let firstIncompleteDate = null;
  while (rows.length < limit && pages < maxPages) {
    const size = Math.min(pageSize, limit - rows.length);
    const data = await client.request(
      "POST",
      url,
      requestBody({ from, to, dimensions, rowLimit: size, startRow, type, dataState, aggregationType, filters })
    );
    pages += 1;
    const incomplete = data.metadata?.first_incomplete_date;
    if (isIsoDay(incomplete) && (firstIncompleteDate === null || incomplete < firstIncompleteDate)) {
      firstIncompleteDate = incomplete;
    }
    const received = data.rows ?? [];
    const batch = received.slice(0, size);
    for (const row of batch) {
      rows.push({
        keys: dimensions.map((_, index) => row.keys?.[index] ?? ""),
        clicks: countOf(row.clicks),
        impressions: countOf(row.impressions),
        ctr: ratioOf(row.ctr),
        position: positionOf(row.position),
      });
    }
    startRow += batch.length;
    lastPageFull = received.length >= size;
    if (!lastPageFull) break;
  }
  const truncated = lastPageFull;
  const notes = truncated
    ? [`Row cap reached at ${rows.length} rows, there may be more rows, narrow the query or raise rowLimit (max ${maxLimit})`]
    : [];
  return { rows, pages, truncated, notes, firstIncompleteDate };
}

export function fetchBulkRows(client, siteUrl, options) {
  return fetchSearchRows(client, siteUrl, {
    ...options,
    limit: BULK_LIMIT,
    pageSize: BULK_PAGE_SIZE,
    maxPages: BULK_MAX_PAGES,
    maxLimit: BULK_LIMIT,
  });
}

export function lagNote(toDate, now) {
  const threshold = addDays(new Date(`${formatDay(now)}T00:00:00Z`), -LAG_DAYS);
  if (toDate < threshold) return null;
  return `Search Console data lags about ${LAG_DAYS} days: the last ${LAG_DAYS} days of the period are partial or missing`;
}

function incompleteNote(firstIncompleteDate, to) {
  if (to < firstIncompleteDate) return null;
  return `Search Console reports data as incomplete from ${firstIncompleteDate} (Pacific time) onwards, days from that date are partial`;
}

function shapeRows(rows, dimensions, mode, minImpressions, siteUrl) {
  const queryIndex = dimensions.indexOf("query");
  const pageIndex = dimensions.indexOf("page");
  let suppressed = 0;
  const shaped = [];
  for (const row of rows) {
    const keys = [...row.keys];
    if (pageIndex !== -1) keys[pageIndex] = safePageUrl(keys[pageIndex], siteUrl);
    const dateIndex = dimensions.indexOf("date");
    const countryIndex = dimensions.indexOf("country");
    const deviceIndex = dimensions.indexOf("device");
    if (dateIndex !== -1) keys[dateIndex] = safeDay(keys[dateIndex]);
    if (countryIndex !== -1) keys[countryIndex] = safeCountry(keys[countryIndex], INVALID);
    if (deviceIndex !== -1) keys[deviceIndex] = safeDevice(keys[deviceIndex], INVALID);
    if (queryIndex !== -1 && mode !== "none") {
      if (!(row.impressions >= minImpressions)) {
        suppressed += 1;
        continue;
      }
      if (mode === "redacted") {
        const text = redactQuery(keys[queryIndex]);
        if (text === null) {
          suppressed += 1;
          continue;
        }
        keys[queryIndex] = text;
      }
    }
    const entries = dimensions.map((name, index) => [name, keys[index]]).filter(([name]) => !(name === "query" && mode === "none"));
    shaped.push({
      ...Object.fromEntries(entries),
      clicks: row.clicks,
      impressions: row.impressions,
      ctr: row.ctr,
      position: row.position,
    });
  }
  return { rows: shaped, suppressed };
}

export async function searchAnalytics(ctx, args) {
  const settings = settingsOf(ctx.config);
  const site = resolveSite(ctx.config, args.site);
  const { fromDate, toDate } = parseRange(args.from, args.to);
  const dimensions = validateDimensions(args.dimensions ?? []);
  const limit = resolveRowLimit(args.rowLimit);
  const type = resolveChoice(args.type, SEARCH_TYPES, "type");
  const dataState = resolveChoice(args.dataState, DATA_STATES, "dataState");
  const aggregationType = resolveChoice(args.aggregationType, AGGREGATION_TYPES, "aggregationType");
  const mode = resolveQueryTextMode(args.queryText, settings.allowRawQueries);
  const from = formatDay(fromDate);
  const to = formatDay(toDate);
  const result = await fetchSearchRows(ctx.client, site.siteUrl, { from, to, dimensions, limit, type, dataState, aggregationType });
  const notes = [...result.notes];
  const incomplete = result.firstIncompleteDate ? incompleteNote(result.firstIncompleteDate, to) : null;
  if (incomplete) {
    notes.push(incomplete);
  } else if (!result.firstIncompleteDate) {
    const lag = lagNote(toDate, ctx.now());
    if (lag) notes.push(lag);
  }
  const shaped = shapeRows(result.rows, dimensions, mode, settings.minImpressions, site.siteUrl);
  const hasQuery = dimensions.includes("query");
  if (hasQuery && mode === "none") {
    notes.push("Query text is hidden (queryText=none); pass queryText=redacted for filtered text, raw needs GSC_ALLOW_RAW_QUERIES=1 on the server");
  }
  if (shaped.suppressed > 0) {
    notes.push(`${shaped.suppressed} query rows were suppressed (below ${settings.minImpressions} impressions or matching personal data patterns)`);
  }
  return {
    site: { siteUrl: site.siteUrl, project: site.project },
    from,
    to,
    dimensions,
    type: type ?? "web",
    dataState: dataState ?? "final",
    queryText: mode,
    firstIncompleteDate: result.firstIncompleteDate,
    returnedRows: shaped.rows.length,
    suppressedQueries: shaped.suppressed,
    truncated: result.truncated,
    notes,
    rows: shaped.rows,
  };
}
