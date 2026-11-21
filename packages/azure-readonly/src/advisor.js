import { describeFailure, failureNote } from "./errors.js";
import { currentWindow, dayPoint, makeSeries } from "./series-util.js";

export const ADVISOR_CATEGORIES = ["Cost", "Security", "HighAvailability", "Performance", "OperationalExcellence"];
export const HEALTH_STATES = ["Available", "Unavailable", "Degraded", "Unknown"];

const ADVISOR_QUERY =
  'advisorresources | where type =~ "microsoft.advisor/recommendations" | project category = tostring(properties.category), impact = tostring(properties.impact), title = tostring(properties.shortDescription.problem)';
const HEALTH_QUERY =
  'healthresources | where type =~ "microsoft.resourcehealth/availabilitystatuses" | project id, state = tostring(properties.availabilityState)';

async function runGraph(ctx, key, query) {
  const result = await ctx.memo(`graph|${ctx.subscriptionId}|${key}`, () =>
    ctx.clients.resourceGraph.resources({ subscriptions: [ctx.subscriptionId], query, options: { top: 1000 } })
  );
  return { rows: result?.data ?? [], truncated: result?.resultTruncated === "true" };
}

export async function fetchAdvisor(ctx) {
  const { rows, truncated } = await runGraph(ctx, "advisor", ADVISOR_QUERY);
  const counts = new Map(ADVISOR_CATEGORIES.map((category) => [category, 0]));
  for (const row of rows) {
    const category = row.category || "Unknown";
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const items = rows.map((row) => ({ category: row.category || "Unknown", impact: row.impact || "Unknown", title: row.title || "" }));
  return { counts, items, truncated };
}

function parseHealthId(id) {
  const parts = String(id).split("/");
  return { resourceType: parts[6] && parts[7] ? `${parts[6]}/${parts[7]}` : "unknown", name: parts[8] ?? "unknown" };
}

export async function fetchResourceHealth(ctx) {
  const { rows, truncated } = await runGraph(ctx, "health", HEALTH_QUERY);
  const counts = new Map(HEALTH_STATES.map((state) => [state, 0]));
  const affected = [];
  for (const row of rows) {
    const state = row.state || "Unknown";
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

export async function collectAdvisor(ctx) {
  if (!ctx.clients.resourceGraph) return { series: [], notes: [] };
  if (!currentWindow(ctx.fromDate, ctx.toDate, ctx.now).includesToday) return { series: [], notes: [] };
  try {
    const { counts, truncated } = await fetchAdvisor(ctx);
    return { series: countSeries(ctx, "advisor_recommendations", "category", counts, truncated), notes: [] };
  } catch (error) {
    return {
      series: unknownSeries(ctx, "advisor_recommendations", "category", ADVISOR_CATEGORIES),
      notes: [failureNote(ctx.label, "advisor recommendations", describeFailure(error, "resourceGraph", { resource: "advisor", service: "resource graph" }))],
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
      notes: [failureNote(ctx.label, "resource health", describeFailure(error, "resourceGraph", { resource: "resource health", service: "resource graph" }))],
    };
  }
}
