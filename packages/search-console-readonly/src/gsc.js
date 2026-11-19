import { normalizeSiteUrl } from "./config.js";
import { addDays, formatDay, parseRange } from "./dates.js";

export const ALLOWED_DIMENSIONS = ["query", "page", "date", "country", "device"];
export const MAX_DIMENSIONS = 5;
export const DEFAULT_ROW_LIMIT = 1000;
export const MAX_ROW_LIMIT = 10000;
export const PAGE_SIZE = 2500;
export const MAX_PAGES = 4;
export const LAG_DAYS = 3;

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

function numberOf(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export async function fetchSearchRows(client, siteUrl, { from, to, dimensions, limit }) {
  const url = `${siteUrlPath(siteUrl)}/searchAnalytics/query`;
  const rows = [];
  let startRow = 0;
  let pages = 0;
  let lastPageFull = false;
  while (rows.length < limit && pages < MAX_PAGES) {
    const pageSize = Math.min(PAGE_SIZE, limit - rows.length);
    const data = await client.request("POST", url, {
      startDate: from,
      endDate: to,
      dimensions,
      rowLimit: pageSize,
      startRow,
    });
    pages += 1;
    const received = data.rows ?? [];
    const batch = received.slice(0, pageSize);
    for (const row of batch) {
      rows.push({
        keys: dimensions.map((_, index) => row.keys?.[index] ?? ""),
        clicks: numberOf(row.clicks),
        impressions: numberOf(row.impressions),
        ctr: numberOf(row.ctr),
        position: numberOf(row.position),
      });
    }
    startRow += batch.length;
    lastPageFull = received.length >= pageSize;
    if (!lastPageFull) break;
  }
  const truncated = lastPageFull;
  const notes = truncated
    ? [`Row cap reached at ${rows.length} rows, there may be more rows, narrow the query or raise rowLimit (max ${MAX_ROW_LIMIT})`]
    : [];
  return { rows, pages, truncated, notes };
}

export function lagNote(toDate, now) {
  const threshold = addDays(new Date(`${formatDay(now)}T00:00:00Z`), -LAG_DAYS);
  if (toDate < threshold) return null;
  return `Search Console data lags about ${LAG_DAYS} days: the last ${LAG_DAYS} days of the period are partial or missing`;
}

export async function searchAnalytics(ctx, args) {
  const site = resolveSite(ctx.config, args.site);
  const { fromDate, toDate } = parseRange(args.from, args.to);
  const dimensions = validateDimensions(args.dimensions ?? []);
  const limit = resolveRowLimit(args.rowLimit);
  const from = formatDay(fromDate);
  const to = formatDay(toDate);
  const result = await fetchSearchRows(ctx.client, site.siteUrl, { from, to, dimensions, limit });
  const notes = [...result.notes];
  const lag = lagNote(toDate, ctx.now());
  if (lag) notes.push(lag);
  return {
    site: { siteUrl: site.siteUrl, project: site.project },
    from,
    to,
    dimensions,
    returnedRows: result.rows.length,
    truncated: result.truncated,
    notes,
    rows: result.rows.map((row) => ({
      ...Object.fromEntries(dimensions.map((name, index) => [name, row.keys[index]])),
      clicks: row.clicks,
      impressions: row.impressions,
      ctr: row.ctr,
      position: row.position,
    })),
  };
}
