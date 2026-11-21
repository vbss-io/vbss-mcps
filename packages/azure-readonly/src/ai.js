import { describeFailure, failureNote } from "./errors.js";
import { dailySeries, listMetricNames, queryDailyMetrics } from "./metrics.js";
import { resolveOrNote } from "./resources.js";
import { safeName } from "./safe.js";
import { metricWindow } from "./series-util.js";

const TOKEN_METRICS = [
  ["ProcessedPromptTokens", "ai_tokens_prompt"],
  ["GeneratedTokens", "ai_tokens_completion"],
  ["TokenTransaction", "ai_tokens_total"],
];
const REQUESTS_METRIC = "AzureOpenAIRequests";
const DEPLOYMENT_FILTER = "ModelDeploymentName eq '*'";
const REQUESTS_FILTER = "ModelDeploymentName eq '*' and StatusCode eq '*'";

function deploymentOf(dimensions) {
  const value = dimensions.modeldeploymentname;
  return value === undefined ? "*" : safeName(value);
}

function addTo(map, deployment, day, amount) {
  if (!map.has(deployment)) map.set(deployment, new Map());
  const days = map.get(deployment);
  days.set(day, (days.get(day) ?? 0) + amount);
}

function collectRequests(metrics) {
  const total = new Map();
  const throttled = new Map();
  for (const metric of metrics) {
    for (const timeseries of metric.timeseries) {
      const deployment = deploymentOf(timeseries.dimensions);
      const isThrottle = timeseries.dimensions.statuscode === "429";
      for (const [day, point] of timeseries.byDay) {
        if (typeof point.total !== "number") continue;
        addTo(total, deployment, day, point.total);
        if (isThrottle) addTo(throttled, deployment, day, point.total);
      }
    }
  }
  return { total, throttled };
}

export async function collectAiUsage(ctx) {
  const series = [];
  const notes = [];
  const { monitor } = ctx.clients;
  const window = metricWindow(ctx.fromDate, ctx.toDate, ctx.now);
  if (!monitor || window === null) return { series, notes };
  const resolved = await resolveOrNote(ctx, "ai");
  notes.push(...resolved.notes);
  if (window.clipped) notes.push(`${ctx.label}: ai metrics limited to the last 31 days of the period`);
  for (const resource of resolved.resources) {
    const base = { organization: ctx.org, subscriptionId: ctx.subscriptionId, account: resource.name };
    try {
      const available = await ctx.memo(`defs|${resource.id}`, () => listMetricNames(monitor, resource.id, ctx.gate));
      const tokenMetrics = TOKEN_METRICS.filter(([name]) => available.has(name));
      if (tokenMetrics.length > 0) {
        const metrics = await queryDailyMetrics(monitor, resource.id, {
          metricNames: tokenMetrics.map(([name]) => name),
          aggregation: "Total",
          filter: DEPLOYMENT_FILTER,
          window,
          gate: ctx.gate,
        });
        for (const [name, seriesName] of tokenMetrics) {
          const metric = metrics.find((entry) => entry.name === name);
          for (const timeseries of metric?.timeseries ?? []) {
            const deployment = deploymentOf(timeseries.dimensions);
            series.push(
              dailySeries(seriesName, "count", { ...base, deployment }, window, (day) => timeseries.byDay.get(day)?.total)
            );
          }
        }
      }
      if (available.has(REQUESTS_METRIC)) {
        const metrics = await queryDailyMetrics(monitor, resource.id, {
          metricNames: [REQUESTS_METRIC],
          aggregation: "Total",
          filter: REQUESTS_FILTER,
          window,
          gate: ctx.gate,
        });
        const { total, throttled } = collectRequests(metrics);
        for (const [deployment, days] of total) {
          const dims = { ...base, deployment };
          series.push(dailySeries("ai_requests", "count", dims, window, (day) => days.get(day)));
          series.push(
            dailySeries("ai_requests_429", "count", dims, window, (day) =>
              days.has(day) ? (throttled.get(deployment)?.get(day) ?? 0) : undefined
            )
          );
        }
      }
      if (tokenMetrics.length === 0 && !available.has(REQUESTS_METRIC)) {
        notes.push(`${ctx.label}: ai account ${resource.name} exposes none of the expected metrics`);
      }
    } catch (error) {
      notes.push(failureNote(ctx.label, `ai metrics for ${resource.name}`, describeFailure(error, "metrics")));
    }
  }
  return { series, notes };
}
