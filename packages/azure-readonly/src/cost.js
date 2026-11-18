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

export function isUnsupportedColumnError(error) {
  const status = error?.statusCode ?? error?.status;
  if (status !== 400) return false;
  return /column|aggregat|support|invalid|unknown|not valid/i.test(`${error.code || ""} ${error.message || ""}`);
}

function currencyOf(rows) {
  const row = rows[0];
  if (!row) return null;
  return row.Currency ?? row.BillingCurrency ?? row.BillingCurrencyCode ?? null;
}

export async function queryWithFallback(costManagement, scope, params) {
  const attempts = [RICH_COLUMNS, BASE_COLUMNS];
  for (let i = 0; i < attempts.length; i++) {
    const columns = attempts[i];
    const query = buildBreakdownQuery({ ...params, columns });
    try {
      const result = await withRetry(() => costManagement.query.usage(scope, query));
      const parsed = parseCostResult(result);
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
      };
    } catch (error) {
      if (i === attempts.length - 1 || !isUnsupportedColumnError(error)) throw error;
    }
  }
}
