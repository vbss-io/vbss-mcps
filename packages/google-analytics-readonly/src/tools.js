import { z } from "zod";
import { ALLOWED_DIMENSIONS, ALLOWED_METRICS, MAX_DIMENSIONS, MAX_METRICS, MAX_ROW_LIMIT, describeProperties, runReport } from "./ga4.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { errorResult, messageOf, textResult, truncatedResult } from "./util.js";

function failure(ctx, error) {
  return errorResult(ctx.auth.redact(messageOf(error)));
}

export function registerTools(server, ctx) {
  server.tool(
    "run_report",
    `Read-only GA4 Data API runReport for one allowed property. Metrics and dimensions are restricted to a safe allowlist. Allowed properties: ${describeProperties(ctx.config)}.`,
    {
      property: z.string().describe("GA4 property id or project name, one of the properties declared in GA4_PROPERTIES"),
      from: z.string().describe("Start date (ISO, e.g., 2026-10-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-10-31)"),
      metrics: z
        .array(z.enum(ALLOWED_METRICS))
        .min(1)
        .max(MAX_METRICS)
        .describe(`Metrics (${ALLOWED_METRICS.join(", ")})`),
      dimensions: z
        .array(z.enum(ALLOWED_DIMENSIONS))
        .max(MAX_DIMENSIONS)
        .optional()
        .describe(`Dimensions (${ALLOWED_DIMENSIONS.join(", ")})`),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_ROW_LIMIT)
        .optional()
        .describe(`Maximum rows returned (default 1000, max ${MAX_ROW_LIMIT})`),
    },
    async (args) => {
      try {
        return truncatedResult(await runReport(ctx, args));
      } catch (error) {
        return failure(ctx, error);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: service account token exchange and a minimal runReport per declared GA4 property, with the latest day that has data.",
    {},
    async () => {
      try {
        return textResult(await collectSourceHealth(ctx));
      } catch (error) {
        return failure(ctx, error);
      }
    }
  );

  server.tool(
    "source_snapshot",
    "Source contract v1 snapshot: monthly activeUsers, sessions, newUsers and keyEvents per declared GA4 property (dimension project), plus a sessionDefaultChannelGroup breakdown when GA4_SNAPSHOT_CHANNELS=true. The current month is partial; missing data is null with unknown completeness, never 0.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-08-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        return textResult(await collectSourceSnapshot(ctx, { from, to }));
      } catch (error) {
        return failure(ctx, error);
      }
    }
  );
}
