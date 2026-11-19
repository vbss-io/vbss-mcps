import { z } from "zod";
import { ALLOWED_DIMENSIONS, MAX_DIMENSIONS, MAX_ROW_LIMIT, describeSites, searchAnalytics } from "./gsc.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { errorResult, messageOf, textResult, truncatedResult } from "./util.js";

function failure(ctx, error) {
  return errorResult(ctx.auth.redact(messageOf(error)));
}

export function registerTools(server, ctx) {
  server.tool(
    "search_analytics",
    `Read-only Search Console searchAnalytics.query for one allowed site. Allowed sites: ${describeSites(ctx.config)}. Search Console data lags about 3 days.`,
    {
      site: z.string().describe("Site url or project name, one of the sites declared in GSC_SITES"),
      from: z.string().describe("Start date (ISO, e.g., 2026-10-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-10-31)"),
      dimensions: z
        .array(z.enum(ALLOWED_DIMENSIONS))
        .max(MAX_DIMENSIONS)
        .optional()
        .describe(`Dimensions (${ALLOWED_DIMENSIONS.join(", ")}); none returns one aggregate row`),
      rowLimit: z
        .number()
        .int()
        .min(1)
        .max(MAX_ROW_LIMIT)
        .optional()
        .describe(`Maximum rows returned (default 1000, max ${MAX_ROW_LIMIT})`),
    },
    async (args) => {
      try {
        return truncatedResult(await searchAnalytics(ctx, args));
      } catch (error) {
        return failure(ctx, error);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: service account token exchange, site permission level and a minimal searchAnalytics query per declared site, with the latest day that has data.",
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
    "Source contract v1 snapshot: monthly clicks, impressions, ctr and position per declared Search Console site (dimension project). Months that include the last 3 days (data lag) are partial; missing data is null with unknown completeness, never 0.",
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
