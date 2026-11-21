import { z } from "zod";
import { fetchTraffic, fetchZone, sumDays } from "./cloudflare.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { registerExtraTools } from "./tools-extra.js";
import { errorResult, messageOf, parseRange, textResult, truncatedResult } from "./util.js";

export function registerTools(server, { client, config, now = () => new Date() }) {
  const secrets = [config.token, config.restToken].filter(Boolean);
  const failure = (error) => errorResult(messageOf(error, secrets));
  registerExtraTools(server, { client, config, now, failure });

  server.tool(
    "list_zones",
    "Lists the Cloudflare zones configured in CLOUDFLARE_ZONES with their project, name, status and plan. Only configured zones are returned.",
    {},
    async () => {
      const zones = [];
      for (const zone of config.zones) {
        try {
          zones.push({ ...zone, ...(await fetchZone(client, zone.zoneTag)) });
        } catch (error) {
          zones.push({ ...zone, error: messageOf(error, secrets) });
        }
      }
      return textResult({ zones });
    }
  );

  server.tool(
    "zone_traffic",
    "Daily HTTP traffic analytics of a configured zone (requests, cachedRequests, pageViews, uniques, threats, bytes) with totals for the period. Queried in monthly chunks through the GraphQL Analytics API; the range is limited to 400 days.",
    {
      zone: z.string().describe("Zone tag configured in CLOUDFLARE_ZONES (use list_zones)"),
      from: z.string().describe("Start date (ISO, e.g., 2026-10-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-10-31)"),
    },
    async ({ zone, from, to }) => {
      try {
        const target = config.zones.find((item) => item.zoneTag === zone);
        if (!target) {
          throw new Error(
            `Zone "${zone}" is not configured. Configured: ${config.zones.map((item) => item.zoneTag).join(", ")}`
          );
        }
        const range = parseRange(from, to);
        const traffic = await fetchTraffic(client, target.zoneTag, range.from, range.to);
        if (traffic.loaded.length === 0) {
          throw new Error(traffic.failed[0].message);
        }
        return truncatedResult({
          zone: target.zoneTag,
          project: target.project,
          from: range.from,
          to: range.to,
          totals: sumDays(traffic.days),
          dayCount: traffic.days.length,
          days: traffic.days,
          notes: [
            ...traffic.failed.map((window) => `analytics query failed for ${window.key}: ${window.message}`),
            ...(traffic.invalidRows > 0 ? [`${traffic.invalidRows} rows with an invalid date were dropped`] : []),
            ...(traffic.unreadableRows > 0 ? [`${traffic.unreadableRows} rows with unreadable numbers, those values are unknown`] : []),
          ],
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: Cloudflare API token verification (status and expiry), reachability of each configured zone and whether its analytics query answers.",
    {},
    async () => {
      try {
        return textResult(await collectSourceHealth({ client, config }, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_snapshot",
    "Source contract v1 snapshot: monthly requests, cached requests, page views, daily-unique sum, threats and bytes per zone with the project dimension. The current month is partial; missing data is null with unknown completeness, never 0.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-08-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        return textResult(await collectSourceSnapshot({ client, config }, { from, to }, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );
}
