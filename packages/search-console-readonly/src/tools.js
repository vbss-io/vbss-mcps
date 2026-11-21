import { z } from "zod";
import { SEARCH_TYPES } from "./config.js";
import { AGGREGATION_TYPES, ALLOWED_DIMENSIONS, DATA_STATES, MAX_DIMENSIONS, MAX_ROW_LIMIT, describeSites, searchAnalytics } from "./gsc.js";
import { QUERY_TEXT_MODES } from "./pii.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { errorResult, messageOf, textResult, truncatedResult } from "./util.js";

function failure(ctx, error) {
  return errorResult(ctx.auth.redact(messageOf(error)));
}

export function registerTools(server, ctx) {
  server.tool(
    "search_analytics",
    `Read-only Search Console searchAnalytics.query for one allowed site. Allowed sites: ${describeSites(ctx.config)}. Search Console data lags about 3 days. Query text is hidden by default (queryText=none); page values never carry query strings or fragments.`,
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
      type: z.enum(SEARCH_TYPES).optional().describe("Search type (default web)"),
      dataState: z.enum(DATA_STATES).optional().describe("final (default) or all (includes fresh, partial data; the response flags the first incomplete date)"),
      aggregationType: z.enum(AGGREGATION_TYPES).optional().describe("auto (default), byPage, byProperty or byNewsShowcasePanel"),
      queryText: z
        .enum(QUERY_TEXT_MODES)
        .optional()
        .describe("Query text handling: none (default, hidden), redacted (floor and personal data filter) or raw (only when the server sets GSC_ALLOW_RAW_QUERIES=1)"),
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
    "Source contract v1 snapshot: monthly clicks, impressions, ctr and position per declared Search Console site (dimension project), plus daily device and country series, search types (GSC_TYPES), brand split (GSC_BRAND_REGEX_*), page groups (GSC_PAGE_GROUPS), opportunity and mover counts, sitemap health and URL inspection counts (GSC_INSPECT_URLS). Partial data is marked from the API first incomplete date; missing data is null with unknown completeness, never 0. No query text, hash or page URL is ever included.",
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
