import { describeFailure, failureNote } from "./errors.js";
import { INVALID_NAME, safeCurrency, safeEnum, safeLabel } from "./safe.js";
import { currentWindow, makeSeries } from "./series-util.js";
import { monthBounds } from "./forecast.js";

export const BUDGETS_API_VERSION = "2025-03-01";
export const MAX_BUDGET_PAGES = 3;
export const MAX_BUDGETS = 20;
export const MAX_BUDGET_NAME = 64;

const MONTHLY_GRAINS = new Set(["monthly", "billingmonth"]);
const OTHER_GRAINS = ["Quarterly", "Annually", "BillingQuarter", "BillingAnnual"];

export function budgetsUrl(subscriptionId) {
  return `https://management.azure.com/subscriptions/${subscriptionId}/providers/Microsoft.CostManagement/budgets?api-version=${BUDGETS_API_VERSION}`;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function hasContent(value) {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.values(value).some(hasContent);
  return true;
}

function budgetName(value) {
  const safe = safeLabel(value);
  return safe === INVALID_NAME ? safe : safe.slice(0, MAX_BUDGET_NAME);
}

function toBudget(item) {
  const properties = isObject(item) ? item.properties : null;
  if (!isObject(properties) || String(properties.category).toLowerCase() !== "cost") return null;
  const spent = isObject(properties.currentSpend) ? properties.currentSpend : {};
  const forecast = isObject(properties.forecastSpend) ? properties.forecastSpend : {};
  const grain = typeof properties.timeGrain === "string" ? properties.timeGrain : "";
  return {
    name: budgetName(item.name),
    amount: numberOrNull(properties.amount),
    spent: numberOrNull(spent.amount),
    forecast: numberOrNull(forecast.amount),
    unit: safeCurrency(spent.unit) ?? safeCurrency(forecast.unit) ?? "unknown",
    monthly: MONTHLY_GRAINS.has(grain.toLowerCase()),
    grain: safeEnum(grain, OTHER_GRAINS),
    scoped: hasContent(properties.filter),
  };
}

export function largestBudgets(budgets) {
  const ranked = [...budgets].sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { kept: ranked.slice(0, MAX_BUDGETS), dropped: Math.max(0, ranked.length - MAX_BUDGETS) };
}

async function listBudgets(ctx) {
  const { items, truncated } = await ctx.memo(`budgets|${ctx.subscriptionId}`, () =>
    ctx.gate.run(1, () =>
      ctx.clients.rest.getPaged(budgetsUrl(ctx.subscriptionId), { resource: "cost budgets", maxRetries: 0, maxPages: MAX_BUDGET_PAGES })
    )
  );
  return { budgets: items.map(toBudget).filter((budget) => budget !== null), truncated };
}

function point(bounds, value, completeness) {
  return value === null
    ? { from: bounds.start, to: bounds.end, value: null, completeness: "unknown" }
    : { from: bounds.start, to: bounds.end, value, completeness };
}

function percentOf(part, amount) {
  return part !== null && amount !== null && amount > 0 ? round((part / amount) * 100) : null;
}

function seriesFor(ctx, bounds, budget) {
  const dimensions = {
    organization: ctx.org,
    subscriptionId: ctx.subscriptionId,
    budget: budget.name,
    ...(budget.monthly ? {} : { grain: budget.grain }),
    ...(budget.scoped ? { scoped: "true" } : {}),
  };
  const out = [makeSeries("cost_budget", budget.unit, dimensions, [point(bounds, budget.amount, "complete")])];
  if (!budget.monthly) return out;
  out.push(
    makeSeries("cost_budget_spent", budget.unit, dimensions, [point(bounds, budget.spent, "partial")]),
    makeSeries("cost_budget_forecast", budget.unit, dimensions, [point(bounds, budget.forecast, "partial")]),
    makeSeries("cost_budget_used_percent", "percent", dimensions, [point(bounds, percentOf(budget.spent, budget.amount), "partial")]),
    makeSeries("cost_budget_forecast_percent", "percent", dimensions, [point(bounds, percentOf(budget.forecast, budget.amount), "partial")])
  );
  return out;
}

export function unknownBudgetSeries(ctx) {
  if (!ctx.clients.rest) return [];
  if (!currentWindow(ctx.fromDate, ctx.toDate, ctx.now).includesToday) return [];
  const bounds = monthBounds(ctx.todayKey);
  return [
    makeSeries("cost_budget", "unknown", { organization: ctx.org, subscriptionId: ctx.subscriptionId, budget: "*" }, [
      point(bounds, null, "complete"),
    ]),
  ];
}

export async function collectBudgets(ctx) {
  if (!ctx.clients.rest) return { series: [], notes: [] };
  if (!currentWindow(ctx.fromDate, ctx.toDate, ctx.now).includesToday) return { series: [], notes: [] };
  const bounds = monthBounds(ctx.todayKey);
  const notes = [];
  let listed;
  try {
    listed = await listBudgets(ctx);
  } catch (error) {
    notes.push(failureNote(ctx.label, "cost budgets", describeFailure(error, "cost", { resource: "cost budgets" })));
    return { series: unknownBudgetSeries(ctx), notes };
  }
  if (listed.truncated) notes.push(`${ctx.label}: cost budget list truncated after ${MAX_BUDGET_PAGES} pages, some budgets are missing`);
  if (listed.budgets.length === 0) {
    notes.push(`${ctx.label}: no cost budget is configured for this subscription`);
    return { series: [], notes };
  }
  const { kept, dropped } = largestBudgets(listed.budgets);
  if (dropped > 0) notes.push(`${ctx.label}: ${listed.budgets.length} cost budgets found, kept the ${MAX_BUDGETS} largest by amount`);
  const otherGrains = kept.filter((budget) => !budget.monthly).length;
  if (otherGrains > 0) notes.push(`${ctx.label}: ${otherGrains} cost budget(s) with a non-monthly time grain reported as cost_budget only`);
  return { series: kept.flatMap((budget) => seriesFor(ctx, bounds, budget)), notes };
}
