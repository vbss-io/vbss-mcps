import { safeInstant } from "./safe.js";
import { addDays, makeSeries } from "./series-util.js";

export async function listMetricNames(monitor, resourceUri, gate) {
  return gate.retry(async () => {
    const names = new Set();
    for await (const definition of monitor.metricDefinitions.list(resourceUri)) {
      if (definition.name?.value) names.add(definition.name.value);
    }
    return names;
  });
}

export async function queryDailyMetrics(monitor, resourceUri, { metricNames, aggregation, filter, window, gate }) {
  const options = {
    metricnames: metricNames.join(","),
    timespan: `${window.fromKey}T00:00:00Z/${addDays(window.toKey, 1)}T00:00:00Z`,
    interval: "P1D",
    aggregation,
  };
  if (filter) options.filter = filter;
  const response = await gate.retry(() => monitor.metrics.list(resourceUri, options));
  return (response.value ?? []).map((metric) => ({
    name: metric.name?.value,
    timeseries: (metric.timeseries ?? []).map((timeseries) => {
      const dimensions = Object.create(null);
      for (const item of timeseries.metadatavalues ?? []) {
        if (item.name?.value) dimensions[item.name.value.toLowerCase()] = item.value;
      }
      const byDay = new Map();
      for (const point of timeseries.data ?? []) {
        const instant = safeInstant(point.timeStamp);
        if (instant !== null) byDay.set(instant.toISOString().slice(0, 10), point);
      }
      return { dimensions, byDay };
    }),
  }));
}

export function dailySeries(metric, unit, dimensions, window, valueFor) {
  const points = window.keys.map((key) => {
    const value = valueFor(key);
    if (typeof value !== "number" || Number.isNaN(value)) {
      return { from: key, to: key, value: null, completeness: "unknown" };
    }
    return { from: key, to: key, value, completeness: key >= window.todayKey ? "partial" : "complete" };
  });
  return makeSeries(metric, unit, dimensions, points);
}
