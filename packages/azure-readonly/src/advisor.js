import { describeFailure, failureNote } from "./errors.js";
import { safeEnum, safeGuid, safeName, safeResourceType, safeTypePath } from "./safe.js";
import { currentWindow, dayPoint, makeSeries } from "./series-util.js";

export const ADVISOR_CATEGORIES = ["Cost", "Security", "HighAvailability", "Performance", "OperationalExcellence"];
export const HEALTH_STATES = ["Available", "Unavailable", "Degraded", "Unknown"];
export const IMPACTS = ["High", "Medium", "Low"];

const ADVISOR_QUERY =
  'advisorresources | where type =~ "microsoft.advisor/recommendations" | project category = tostring(properties.category), impact = tostring(properties.impact), recommendationTypeId = tostring(properties.recommendationTypeId), resourceType = tostring(properties.impactedField), resourceName = tostring(properties.impactedValue)';
const HEALTH_QUERY =
  'healthresources | where type =~ "microsoft.resourcehealth/availabilitystatuses" | project id, state = tostring(properties.availabilityState)';

async function runGraph(ctx, key, query) {
  const result = await ctx.memo(`graph|${ctx.subscriptionId}|${key}`, () =>
    ctx.gate.retry(() => ctx.clients.resourceGraph.resources({ subscriptions: [ctx.subscriptionId], query, options: { top: 1000 } }))
  );
  return { rows: result?.data ?? [], truncated: result?.resultTruncated === "true" };
}

export async function fetchAdvisor(ctx) {
  const { rows, truncated } = await runGraph(ctx, "advisor", ADVISOR_QUERY);
  const counts = new Map(ADVISOR_CATEGORIES.map((category) => [category, 0]));
  const items = rows.map((row) => ({
    category: safeEnum(row.category, ADVISOR_CATEGORIES),
    impact: safeEnum(row.impact, IMPACTS),
    recommendationTypeId: safeGuid(row.recommendationTypeId),
    resourceType: safeTypePath(row.resourceType),
    resourceName: safeName(row.resourceName),
  }));
  for (const item of items) counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  return { counts, items, truncated };
}

function parseHealthId(id) {
  const parts = String(id).split("/");
  return { resourceType: safeResourceType(`${parts[6]}/${parts[7]}`), name: safeName(parts[8]) };
}

export async function fetchResourceHealth(ctx) {
  const { rows, truncated } = await runGraph(ctx, "health", HEALTH_QUERY);
  const counts = new Map(HEALTH_STATES.map((state) => [state, 0]));
  const affected = [];
  for (const row of rows) {
    const state = safeEnum(row.state, HEALTH_STATES);
    counts.set(state, (counts.get(state) ?? 0) + 1);
    if (state !== "Available") affected.push({ ...parseHealthId(row.id), state });
  }
  return { counts, affected, truncated };
}

function countSeries(ctx, metric, dimensionName, counts, truncated) {
  return [...counts].map(([value, count]) =>
    makeSeries(metric, "count", { organization: ctx.org, subscriptionId: ctx.subscriptionId, [dimensionName]: value }, [
      dayPoint(ctx.todayKey, count, truncated ? "partial" : "complete"),
    ])
  );
}

function unknownSeries(ctx, metric, dimensionName, values) {
  return values.map((value) =>
    makeSeries(metric, "count", { organization: ctx.org, subscriptionId: ctx.subscriptionId, [dimensionName]: value }, [
      dayPoint(ctx.todayKey, null, "unknown"),
    ])
  );
}

export function unknownAdvisorSeries(ctx) {
  if (!ctx.clients.resourceGraph) return [];
  if (!currentWindow(ctx.fromDate, ctx.toDate, ctx.now).includesToday) return [];
  return unknownSeries(ctx, "advisor_recommendations", "category", ADVISOR_CATEGORIES);
}

export function unknownResourceHealthSeries(ctx) {
  if (!ctx.clients.resourceGraph) return [];
  if (!currentWindow(ctx.fromDate, ctx.toDate, ctx.now).includesToday) return [];
  return unknownSeries(ctx, "resource_health_resources", "state", HEALTH_STATES);
}

export async function collectAdvisor(ctx) {
  if (!ctx.clients.resourceGraph) return { series: [], notes: [] };
  if (!currentWindow(ctx.fromDate, ctx.toDate, ctx.now).includesToday) return { series: [], notes: [] };
  try {
    const { counts, truncated } = await fetchAdvisor(ctx);
    return { series: countSeries(ctx, "advisor_recommendations", "category", counts, truncated), notes: [] };
  } catch (error) {
    return {
      series: unknownSeries(ctx, "advisor_recommendations", "category", ADVISOR_CATEGORIES),
      notes: [failureNote(ctx.label, "advisor recommendations", describeFailure(error, "resourceGraph", { resource: "advisor" }))],
    };
  }
}

export async function collectResourceHealth(ctx) {
  if (!ctx.clients.resourceGraph) return { series: [], notes: [] };
  if (!currentWindow(ctx.fromDate, ctx.toDate, ctx.now).includesToday) return { series: [], notes: [] };
  try {
    const { counts, truncated } = await fetchResourceHealth(ctx);
    return { series: countSeries(ctx, "resource_health_resources", "state", counts, truncated), notes: [] };
  } catch (error) {
    return {
      series: unknownSeries(ctx, "resource_health_resources", "state", HEALTH_STATES),
      notes: [failureNote(ctx.label, "resource health", describeFailure(error, "resourceGraph", { resource: "resource health" }))],
    };
  }
}
