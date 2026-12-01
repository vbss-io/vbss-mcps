import { queryWithFallback } from "./cost.js";
import { describeFailure, failureNote } from "./errors.js";
import { currentWindow, daysInMonthOf, makeSeries, valueOf } from "./series-util.js";
import { parseCostResult } from "./util.js";

export const FORECAST_API_VERSION = "2026-06-01";

export function monthBounds(todayKey) {
  const start = `${todayKey.slice(0, 7)}-01`;
  const end = `${todayKey.slice(0, 7)}-${String(daysInMonthOf(todayKey)).padStart(2, "0")}`;
  return { start, end };
}

function sumRows(rows) {
  let total = 0;
  let counted = 0;
  let currency = null;
  for (const row of rows) {
    const picked = valueOf(row);
    if (!picked) continue;
    total += picked.value;
    counted += 1;
    if (currency === null && picked.unit !== "unknown") currency = picked.unit;
  }
  return counted === 0 ? null : { total, currency };
}

async function fromForecastApi(ctx, bounds) {
  const url = `https://management.azure.com/subscriptions/${ctx.subscriptionId}/providers/Microsoft.CostManagement/forecast?api-version=${FORECAST_API_VERSION}`;
  const body = {
    type: "ActualCost",
    timeframe: "Custom",
    timePeriod: { from: `${bounds.start}T00:00:00Z`, to: `${bounds.end}T23:59:59Z` },
    includeActualCost: true,
    dataset: {
      granularity: "Daily",
      aggregation: { totalCost: { name: "PreTaxCost", function: "Sum" } },
    },
  };
  const response = await ctx.memo(`forecast|${ctx.subscriptionId}|${bounds.start}`, () =>
    ctx.gate.run(1, () => ctx.clients.rest.post(url, body, { resource: "cost forecast", maxRetries: 0 }))
  );
  const { rows } = parseCostResult(response.body?.properties ?? response.body ?? {});
  return sumRows(rows);
}

async function fromRunRate(ctx, bounds) {
  const scope = `subscriptions/${ctx.subscriptionId}`;
  const result = await ctx.memo(`runrate|${scope}|${bounds.start}`, () =>
    queryWithFallback(
      ctx.clients.costManagement,
      scope,
      {
        costType: "ActualCost",
        granularity: "Daily",
        groupBy: [],
        fromDate: new Date(`${bounds.start}T00:00:00Z`),
        toDate: ctx.now,
      },
      { gate: ctx.gate, richSupport: ctx.pacing.richSupport }
    )
  );
  const days = new Set();
  const usable = [];
  for (const row of result.rows) {
    if (!valueOf(row)) continue;
    usable.push(row);
    days.add(String(row.UsageDate ?? row.BillingMonth ?? usable.length));
  }
  const sum = sumRows(usable);
  if (sum === null || days.size === 0) return null;
  return { total: (sum.total / days.size) * daysInMonthOf(ctx.todayKey), currency: sum.currency };
}

export async function computeMonthEndForecast(ctx) {
  const bounds = monthBounds(ctx.todayKey);
  const notes = [];
  const outcome = { value: null, currency: null, method: "forecast", month: ctx.todayKey.slice(0, 7), notes };
  if (ctx.clients.rest && ctx.pacing.forecastEmpty.has(ctx.subscriptionId)) {
    notes.push(`${ctx.label}: forecast returned no data for this offer (remembered), used run-rate`);
  } else if (ctx.clients.rest) {
    try {
      const forecast = await fromForecastApi(ctx, bounds);
      if (forecast !== null) return { ...outcome, value: forecast.total, currency: forecast.currency };
      ctx.pacing.forecastEmpty.add(ctx.subscriptionId);
      notes.push(`${ctx.label}: forecast returned no data for this offer, used run-rate`);
    } catch (error) {
      notes.push(failureNote(ctx.label, "cost forecast", describeFailure(error, "cost", { resource: "cost forecast" })) + ", used run-rate");
    }
  }
  outcome.method = "run-rate";
  if (!ctx.clients.costManagement) return outcome;
  try {
    const rate = await fromRunRate(ctx, bounds);
    if (rate !== null) return { ...outcome, value: rate.total, currency: rate.currency };
    notes.push(`${ctx.label}: no cost rows for the month, run-rate unknown`);
  } catch (error) {
    notes.push(failureNote(ctx.label, "cost run-rate", describeFailure(error, "cost", { resource: "cost management" })));
  }
  return outcome;
}

export function unknownForecastSeries(ctx) {
  if (!ctx.clients.rest && !ctx.clients.costManagement) return [];
  if (!currentWindow(ctx.fromDate, ctx.toDate, ctx.now).includesToday) return [];
  const bounds = monthBounds(ctx.todayKey);
  return [
    makeSeries("cost_forecast_month_end", "unknown", { organization: ctx.org, subscriptionId: ctx.subscriptionId, method: "run-rate" }, [
      { from: bounds.start, to: bounds.end, value: null, completeness: "unknown" },
    ]),
  ];
}

export async function collectForecast(ctx) {
  if (!ctx.clients.rest && !ctx.clients.costManagement) return { series: [], notes: [] };
  const { includesToday } = currentWindow(ctx.fromDate, ctx.toDate, ctx.now);
  if (!includesToday) return { series: [], notes: [] };
  const forecast = await computeMonthEndForecast(ctx);
  const bounds = monthBounds(ctx.todayKey);
  const point =
    forecast.value === null
      ? { from: bounds.start, to: bounds.end, value: null, completeness: "unknown" }
      : { from: bounds.start, to: bounds.end, value: forecast.value, completeness: "partial" };
  return {
    series: [
      makeSeries(
        "cost_forecast_month_end",
        forecast.currency ?? "unknown",
        { organization: ctx.org, subscriptionId: ctx.subscriptionId, method: forecast.method },
        [point]
      ),
    ],
    notes: forecast.notes,
  };
}
