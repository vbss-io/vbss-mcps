import { z } from "zod";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";

function textResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(message) {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

export function hasMetrics(clientManager) {
  return [...clientManager.configs.values()].some(
    (config) => Array.isArray(config.metrics) && config.metrics.length > 0
  );
}

export function registerSourceTools(server, clientManager, { maxDocs, now = () => new Date(), timezone = "UTC" } = {}) {
  server.tool(
    "source_health",
    "Source contract v1 health document: connectivity per organization with metrics, and for each configured metric whether its collection is allowed by the allowlist and readable, with the latest data month (month precision only).",
    {},
    async () => {
      try {
        return textResult(await collectSourceHealth(clientManager, now(), timezone));
      } catch (error) {
        return errorResult(error.message);
      }
    }
  );

  server.tool(
    "source_snapshot",
    "Source contract v1 snapshot: one aggregation per configured metric grouped by month or day (and dimensions). Fixed windows: month metrics cover whole months and never emit the current month when they have dimensions or minGroupSize above 1; day metrics stop at yesterday. Aggregates only, no documents. Missing data is null with unknown completeness, never 0.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-10-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        return textResult(await collectSourceSnapshot(clientManager, { from, to }, { now: now(), timezone, maxRows: maxDocs }));
      } catch (error) {
        return errorResult(error.message);
      }
    }
  );
}
