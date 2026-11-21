import { z } from "zod";
import { loadInstrumentation } from "./admin.js";
import {
  ALLOWED_DIMENSIONS,
  ALLOWED_METRICS,
  MAX_DIMENSIONS,
  MAX_METRICS,
  MAX_ROW_LIMIT,
  describeProperties,
  resolveProperty,
  runReport,
} from "./ga4.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { GoogleAuthError } from "./google-auth.js";
import { GoogleApiError } from "./http.js";
import { classifyError, describeTokenFailure, errorResult, InputError, textResult, truncatedResult } from "./util.js";

function failure(ctx, error) {
  if (error instanceof InputError) return errorResult(ctx.auth.redact(error.message));
  if (error instanceof GoogleAuthError) return errorResult(`token exchange failed (${describeTokenFailure(error)})`);
  if (error instanceof GoogleApiError) {
    return errorResult(`Google Analytics request failed: ${classifyError(error, "request")}`);
  }
  return errorResult("Unexpected error");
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
    "Source contract v1 health document: service account token exchange and a minimal runReport per declared GA4 property, with the latest day that has data, a realtime liveness check (active users in the last 30 minutes), Admin API availability, enabled snapshot features and the Data API quota tokens consumed (details only).",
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
    "Source contract v1 snapshot per declared GA4 property (dimension project): activeUsers, sessions, newUsers, keyEvents, engagedSessions, screenPageViews, engagementRate and averageSessionDuration by month (or by day with GA4_SNAPSHOT_GRANULARITY=day, up to 62 days), keyEvents by event name, optional breakdowns from GA4_SNAPSHOT_DIMENSIONS (channel, first_user_channel, source_medium, device, country, landing_page, new_vs_returning) and an activeUsers funnel proxy from GA4_FUNNEL_EVENTS. The current period is partial; missing data is null with unknown completeness, never 0.",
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

  server.tool(
    "list_instrumentation",
    `Read-only GA4 Admin API listing of what is instrumented: key events (eventName, countingMethod, createTime, custom), custom dimensions and custom metrics (parameterName, scope) per property. The Admin API is a separate Google service that must be enabled; when it is not, each section reports available false with an error class. Allowed properties: ${describeProperties(ctx.config)}.`,
    {
      property: z
        .string()
        .optional()
        .describe("GA4 property id or project name, one of GA4_PROPERTIES (default: all declared properties)"),
    },
    async ({ property }) => {
      try {
        const targets = property === undefined ? ctx.config.properties : [resolveProperty(ctx.config, property)];
        const properties = [];
        for (const target of targets) properties.push(await loadInstrumentation(ctx.client, target));
        return truncatedResult({ properties });
      } catch (error) {
        return failure(ctx, error);
      }
    }
  );
}
