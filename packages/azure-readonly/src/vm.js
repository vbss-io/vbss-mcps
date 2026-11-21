import { describeFailure, failureNote } from "./errors.js";
import { dailySeries, listMetricNames, queryDailyMetrics } from "./metrics.js";
import { resolveOrNote } from "./resources.js";
import { metricWindow } from "./series-util.js";

export const VM_METRICS = [
  ["Percentage CPU", "vm_cpu_percent", "percent"],
  ["Available Memory Bytes", "vm_memory_available_bytes", "bytes"],
  ["Disk Read Bytes", "vm_disk_read_bytes", "bytes"],
  ["Disk Write Bytes", "vm_disk_write_bytes", "bytes"],
  ["Network In Total", "vm_network_in_bytes", "bytes"],
  ["Network Out Total", "vm_network_out_bytes", "bytes"],
  ["CPU Credits Remaining", "vm_cpu_credits_remaining", "count"],
  ["CPU Credits Consumed", "vm_cpu_credits_consumed", "count"],
];

export async function collectVmMetrics(ctx) {
  const series = [];
  const notes = [];
  const { monitor } = ctx.clients;
  const window = metricWindow(ctx.fromDate, ctx.toDate, ctx.now);
  if (!monitor || window === null) return { series, notes };
  const resolved = await resolveOrNote(ctx, "vm");
  notes.push(...resolved.notes);
  if (window.clipped) notes.push(`${ctx.label}: vm metrics limited to the last 31 days of the period`);
  for (const resource of resolved.resources) {
    try {
      const available = await ctx.memo(`defs|${resource.id}`, () => listMetricNames(monitor, resource.id, ctx.gate));
      const supported = VM_METRICS.filter(([name]) => available.has(name));
      if (supported.length === 0) {
        notes.push(`${ctx.label}: vm ${resource.name} exposes none of the expected metrics`);
        continue;
      }
      const metrics = await queryDailyMetrics(monitor, resource.id, {
        metricNames: supported.map(([name]) => name),
        aggregation: "Average,Maximum",
        window,
        gate: ctx.gate,
      });
      for (const [name, seriesName, unit] of supported) {
        const timeseries = metrics.find((entry) => entry.name === name)?.timeseries[0];
        for (const [stat, field] of [["avg", "average"], ["max", "maximum"]]) {
          const dimensions = { organization: ctx.org, subscriptionId: ctx.subscriptionId, vm: resource.name, stat };
          series.push(dailySeries(seriesName, unit, dimensions, window, (day) => timeseries?.byDay.get(day)?.[field]));
        }
      }
    } catch (error) {
      notes.push(failureNote(ctx.label, `vm metrics for ${resource.name}`, describeFailure(error, "metrics")));
    }
  }
  return { series, notes };
}
