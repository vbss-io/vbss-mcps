import { monthsSpanned } from "./cost-gate.js";
import { AzureRestError, classifyStatus, InputError } from "./errors.js";
import { safeCurrency } from "./safe.js";
import { withRetry, parseCostResult } from "./util.js";

export const RICH_COLUMNS = ["PreTaxCost", "CostUSD", "Cost", "CostInBillingCurrency"];
export const BASE_COLUMNS = ["PreTaxCost"];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function parseRange(from, to) {
  if (!from || !to) {
    throw new InputError("from and to are required ISO dates");
  }
  const fromDate = new Date(from);
  const toDate = new Date(DATE_ONLY.test(to) ? `${to}T23:59:59Z` : to);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
    throw new InputError("Invalid date range: from and to must be ISO dates");
  }
  if (toDate < fromDate) {
    throw new InputError("Invalid date range: to is before from");
  }
  return { fromDate, toDate };
}

function aggregationFor(columns) {
  return Object.fromEntries(columns.map((name) => [name, { name, function: "Sum" }]));
}

export function buildBreakdownQuery({ costType, granularity, groupBy, fromDate, toDate, columns }) {
  const dataset = {
    granularity,
    aggregation: aggregationFor(columns),
  };
  if (groupBy && groupBy.length > 0) {
    dataset.grouping = groupBy.map((entry) =>
      typeof entry === "string" ? { name: entry, type: "Dimension" } : { name: entry.name, type: entry.type }
    );
  }
  return {
    type: costType,
    timeframe: "Custom",
    timePeriod: { from: fromDate, to: toDate },
    dataset,
  };
}

const RICH_COLUMN_ERROR = /\b(CostUSD|CostInBillingCurrency)\b|['"`]Cost['"`]|\bCost\b\s+(?:[Cc]olumn|[Aa]ggregation)\b|(?:[Cc]olumn|[Aa]ggregation)\s+['"`]?Cost\b(?!\s*Management)/;
const QUERY_PATH_SUFFIX = "/providers/microsoft.costmanagement/query";
const MANAGEMENT_HOST = /(^|\.)management\.(azure\.com|chinacloudapi\.cn|usgovcloudapi\.net|microsoftazure\.de)$/;

export const MAX_PAGES = 20;

export function isUnsupportedColumnError(error) {
  const status = error?.statusCode ?? error?.status;
  if (status !== 400) return false;
  const text = `${error.code || ""} ${error.message || ""}`;
  return RICH_COLUMN_ERROR.test(text);
}

export function pickCurrency(row) {
  if (!row) return null;
  for (const key of ["Currency", "BillingCurrency", "BillingCurrencyCode"]) {
    const value = safeCurrency(typeof row[key] === "string" ? row[key].trim() : null);
    if (value !== null) return value;
  }
  return null;
}

function currencyOf(rows) {
  for (const row of rows) {
    const currency = pickCurrency(row);
    if (currency !== null) return currency;
  }
  return null;
}

function followableLink(nextLink, scope) {
  try {
    const url = new URL(nextLink);
    if (url.protocol !== "https:" || !MANAGEMENT_HOST.test(url.hostname)) return false;
    const path = url.pathname.toLowerCase();
    if (!path.endsWith(QUERY_PATH_SUFFIX)) return false;
    return path.slice(0, -QUERY_PATH_SUFFIX.length) === `/${scope}`.toLowerCase();
  } catch {
    return false;
  }
}

function retryAfterMs(headers) {
  const raw = typeof headers?.get === "function" ? headers.get("retry-after") : headers?.["retry-after"];
  const seconds = Number(raw);
  if (raw === undefined || raw === null || raw === "" || !Number.isFinite(seconds) || seconds < 0) return undefined;
  return seconds * 1000;
}

async function fetchNextPage(costManagement, nextLink, query, scope, call) {
  const client = costManagement?._client;
  if (!followableLink(nextLink, scope) || typeof client?.pathUnchecked !== "function") return null;
  return call(async () => {
    const response = await client.pathUnchecked(nextLink).post({
      contentType: "application/json",
      headers: { accept: "application/json" },
      body: query,
    });
    if (String(response.status) !== "200") {
      const status = Number(response.status);
      throw new AzureRestError(classifyStatus(status, "cost management"), status, retryAfterMs(response.headers));
    }
    return response.body?.properties ?? response.body ?? {};
  });
}

async function collectPages(costManagement, first, query, scope, maxPages, call) {
  const parsedFirst = parseCostResult(first);
  const columns = parsedFirst.columns;
  const rows = [...parsedFirst.rows];
  const wire = JSON.parse(JSON.stringify(query));
  let nextLink = first?.nextLink ?? null;
  let pages = 1;
  let truncationReason = null;
  while (nextLink) {
    if (pages >= maxPages) {
      truncationReason = "page-cap";
      break;
    }
    const page = await fetchNextPage(costManagement, nextLink, wire, scope, call);
    if (page === null) {
      truncationReason = "unfollowable-link";
      break;
    }
    const parsed = parseCostResult({ columns: page.columns ?? first.columns, rows: page.rows });
    rows.push(...parsed.rows);
    nextLink = page.nextLink ?? null;
    pages += 1;
  }
  return { columns, rows, pages, truncated: truncationReason !== null, truncationReason };
}

export function truncationNote(result) {
  if (!result.truncated) return null;
  if (result.truncationReason === "unfollowable-link") {
    return "Results are incomplete: the continuation link returned by Azure was not followed because it did not point to the expected Cost Management query endpoint.";
  }
  return `Results truncated after ${result.pages} pages; narrow the period or grouping to see the rest.`;
}

async function queryOnce(costManagement, scope, params, { maxPages = MAX_PAGES, gate = null, richSupport = null } = {}) {
  const qpu = monthsSpanned(params.fromDate, params.toDate);
  const call = gate ? (fn) => gate.run(qpu, fn) : (fn) => withRetry(fn);
  const attempts = richSupport?.get(scope) === false ? [BASE_COLUMNS] : [RICH_COLUMNS, BASE_COLUMNS];
  for (let i = 0; i < attempts.length; i++) {
    const columns = attempts[i];
    const query = buildBreakdownQuery({ ...params, columns });
    let first;
    try {
      first = await call(() => costManagement.query.usage(scope, query));
    } catch (error) {
      if (i === attempts.length - 1 || !isUnsupportedColumnError(error)) throw error;
      richSupport?.set(scope, false);
      continue;
    }
    if (columns === RICH_COLUMNS) richSupport?.set(scope, true);
    const parsed = await collectPages(costManagement, first, query, scope, maxPages, call);
    const returnedColumns = RICH_COLUMNS.filter((c) => parsed.columns.includes(c));
    return {
      query: JSON.parse(JSON.stringify(query)),
      columns: parsed.columns,
      rows: parsed.rows,
      currency: currencyOf(parsed.rows),
      requestedColumns: columns,
      returnedColumns,
      notAvailable: RICH_COLUMNS.filter((c) => !returnedColumns.includes(c)),
      fellBack: i > 0 || richSupport?.get(scope) === false,
      pages: parsed.pages,
      truncated: parsed.truncated,
      truncationReason: parsed.truncationReason,
    };
  }
}

export const MAX_QUERY_MONTHS = 12;

export function chunkRange(fromDate, toDate) {
  const chunks = [];
  let start = fromDate;
  while (monthsSpanned(start, toDate) > MAX_QUERY_MONTHS) {
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + MAX_QUERY_MONTHS, 0, 23, 59, 59));
    chunks.push({ fromDate: start, toDate: end });
    start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 1));
  }
  chunks.push({ fromDate: start, toDate });
  return chunks;
}

export async function queryWithFallback(costManagement, scope, params, options = {}) {
  const chunks = chunkRange(params.fromDate, params.toDate);
  if (chunks.length === 1) return queryOnce(costManagement, scope, params, options);
  const results = [];
  for (const chunk of chunks) {
    results.push(await queryOnce(costManagement, scope, { ...params, ...chunk }, options));
  }
  const [first] = results;
  const reasons = results.map((result) => result.truncationReason).filter(Boolean);
  return {
    ...first,
    query: { ...first.query, timePeriod: { from: params.fromDate, to: params.toDate } },
    rows: results.flatMap((result) => result.rows),
    currency: results.map((result) => result.currency).find((currency) => currency !== null) ?? null,
    fellBack: results.some((result) => result.fellBack),
    pages: results.reduce((sum, result) => sum + result.pages, 0),
    truncated: reasons.length > 0,
    truncationReason: reasons[0] ?? null,
    chunks: chunks.length,
  };
}
