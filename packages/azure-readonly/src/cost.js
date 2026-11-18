import { withRetry, parseCostResult } from "./util.js";

export const RICH_COLUMNS = ["PreTaxCost", "CostUSD", "Cost", "CostInBillingCurrency"];
export const BASE_COLUMNS = ["PreTaxCost"];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function parseRange(from, to) {
  if (!from || !to) {
    throw new Error("from and to are required ISO dates");
  }
  const fromDate = new Date(from);
  const toDate = new Date(DATE_ONLY.test(to) ? `${to}T23:59:59Z` : to);
  if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
    throw new Error(`Invalid date range: from="${from}" to="${to}"`);
  }
  if (toDate < fromDate) {
    throw new Error(`Invalid date range: to (${to}) is before from (${from})`);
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
    dataset.grouping = groupBy.map((name) => ({ name, type: "Dimension" }));
  }
  return {
    type: costType,
    timeframe: "Custom",
    timePeriod: { from: fromDate, to: toDate },
    dataset,
  };
}

const COST_COLUMN_NAMES = /\b(PreTaxCost|CostUSD|CostInBillingCurrency)\b|\bCost\b(?!\s+Management)/;
const MANAGEMENT_HOST = /(^|\.)management\.(azure\.com|chinacloudapi\.cn|usgovcloudapi\.net|microsoftazure\.de)$/;

export const MAX_PAGES = 20;

export function isUnsupportedColumnError(error) {
  const status = error?.statusCode ?? error?.status;
  if (status !== 400) return false;
  const text = `${error.code || ""} ${error.message || ""}`;
  return COST_COLUMN_NAMES.test(text) || /aggregat/i.test(text);
}

export function pickCurrency(row) {
  if (!row) return null;
  for (const key of ["Currency", "BillingCurrency", "BillingCurrencyCode"]) {
    const value = row[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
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

function followableLink(nextLink) {
  try {
    const url = new URL(nextLink);
    return url.protocol === "https:" && MANAGEMENT_HOST.test(url.hostname);
  } catch {
    return false;
  }
}

async function fetchNextPage(costManagement, nextLink, query) {
  const client = costManagement?._client;
  if (!followableLink(nextLink) || typeof client?.pathUnchecked !== "function") return null;
  const response = await withRetry(() =>
    client.pathUnchecked(nextLink).post({
      contentType: "application/json",
      headers: { accept: "application/json" },
      body: query,
    })
  );
  if (String(response.status) !== "200") {
    const error = new Error(response.body?.error?.message || `Cost Management next page failed with status ${response.status}`);
    error.statusCode = Number(response.status);
    error.code = response.body?.error?.code;
    throw error;
  }
  return response.body?.properties ?? response.body ?? {};
}

async function collectPages(costManagement, first, query, maxPages) {
  const parsedFirst = parseCostResult(first);
  const columns = parsedFirst.columns;
  const rows = [...parsedFirst.rows];
  const wire = JSON.parse(JSON.stringify(query));
  let nextLink = first?.nextLink ?? null;
  let pages = 1;
  while (nextLink && pages < maxPages) {
    const page = await fetchNextPage(costManagement, nextLink, wire);
    if (page === null) break;
    const parsed = parseCostResult({ columns: page.columns ?? first.columns, rows: page.rows });
    rows.push(...parsed.rows);
    nextLink = page.nextLink ?? null;
    pages += 1;
  }
  return { columns, rows, pages, truncated: Boolean(nextLink) };
}

export async function queryWithFallback(costManagement, scope, params, { maxPages = MAX_PAGES } = {}) {
  const attempts = [RICH_COLUMNS, BASE_COLUMNS];
  for (let i = 0; i < attempts.length; i++) {
    const columns = attempts[i];
    const query = buildBreakdownQuery({ ...params, columns });
    try {
      const first = await withRetry(() => costManagement.query.usage(scope, query));
      const parsed = await collectPages(costManagement, first, query, maxPages);
      const returnedColumns = RICH_COLUMNS.filter((c) => parsed.columns.includes(c));
      return {
        query: JSON.parse(JSON.stringify(query)),
        columns: parsed.columns,
        rows: parsed.rows,
        currency: currencyOf(parsed.rows),
        requestedColumns: columns,
        returnedColumns,
        notAvailable: RICH_COLUMNS.filter((c) => !returnedColumns.includes(c)),
        fellBack: i > 0,
        pages: parsed.pages,
        truncated: parsed.truncated,
      };
    } catch (error) {
      if (i === attempts.length - 1 || !isUnsupportedColumnError(error)) throw error;
    }
  }
}
