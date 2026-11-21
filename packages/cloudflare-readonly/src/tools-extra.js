import { z } from "zod";
import { describeSubscription, fetchAccountSubscriptions, fetchZoneSubscription, summarizeAccountSubscriptions } from "./billing.js";
import { fetchCertificatePacks, soonestDays, summarizeCertificates } from "./certs.js";
import { fetchZone } from "./cloudflare.js";
import { fetchHostTraffic, hostDailyRows } from "./hosts.js";
import { buildR2Series, fetchR2, R2_PRICING } from "./r2.js";
import { aggregateSecurity, fetchSecurityEvents } from "./security.js";
import { adaptiveWindow, classifyError, monthWindows, parseRange, sumNullable, textResult, truncatedResult } from "./util.js";

const ZONE_ARG = z.string().describe("Zone tag configured in CLOUDFLARE_ZONES (use list_zones)");

export function registerExtraTools(server, { client, config, now, failure }) {
  const today = () => now().toISOString().slice(0, 10);

  function configuredZone(zone) {
    const target = config.zones.find((item) => item.zoneTag === zone);
    if (!target) {
      throw new Error(`Zone "${zone}" is not configured. Configured: ${config.zones.map((item) => item.zoneTag).join(", ")}`);
    }
    return target;
  }

  function requireFeature(name) {
    if (!config.features[name]) throw new Error(`${name} is disabled: add ${name} to CLOUDFLARE_FEATURES`);
  }

  function adaptiveQuery(range) {
    const window = adaptiveWindow(range, today());
    if (window.query === null) throw new Error(`Range is outside the adaptive retention (since ${window.earliest})`);
    return window;
  }

  server.tool(
    "host_traffic",
    "Per-host HTTP traffic of a configured zone from the sampled httpRequestsAdaptiveGroups dataset: daily requests, bytes, visits, 4xx/5xx/52x counts and ratios and cache hit ratio per host, with the project of the CLOUDFLARE_HOSTS mapping (unmapped when none matches). Needs CLOUDFLARE_HOSTS; history is limited to the last 30 days.",
    {
      zone: ZONE_ARG,
      from: z.string().describe("Start date (ISO, e.g., 2026-11-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ zone, from, to }) => {
      try {
        if (!config.features.hosts) throw new Error("CLOUDFLARE_HOSTS is not set: per-host traffic is disabled");
        const target = configuredZone(zone);
        const range = parseRange(from, to);
        const window = adaptiveQuery(range);
        const notes = ["sampled dataset: values differ from the unsampled zone totals; 52x is a subset of 5xx"];
        if (range.from < window.earliest) notes.push(`days before ${window.earliest} are outside the adaptive retention and unknown`);
        const traffic = await fetchHostTraffic(client, target.zoneTag, window.query.from, window.query.to);
        if (traffic.cacheProblem !== null) notes.push(`cache ratio unavailable: ${traffic.cacheProblem}`);
        const zoneName = await fetchZone(client, target.zoneTag).then(
          (info) => info.name,
          () => null
        );
        const result = hostDailyRows(traffic, config.hosts, zoneName);
        if (result.invalidHostNames > 0) notes.push(`${result.invalidHostNames} host names failed validation and are grouped under (invalid host)`);
        if (result.droppedRows > 0) notes.push(`${result.droppedRows} rows with an invalid date were dropped`);
        if (result.unreadableRows > 0) notes.push(`${result.unreadableRows} rows with unreadable numbers, those values are unknown`);
        if (result.cappedDays > 0) notes.push(`row limit reached on ${result.cappedDays} days: every value of those days is unknown`);
        return truncatedResult({
          zone: target.zoneTag,
          from: window.query.from,
          to: window.query.to,
          hosts: result.hosts,
          notes,
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "ssl_certificates",
    "Edge certificate packs of a configured zone: type, expiry and days to expiry (soonest certificate per type). Needs SSL and Certificates Read.",
    { zone: ZONE_ARG },
    async ({ zone }) => {
      try {
        requireFeature("certificates");
        const target = configuredZone(zone);
        const certificates = summarizeCertificates(await fetchCertificatePacks(client, target.zoneTag), now().getTime());
        return textResult({
          zone: target.zoneTag,
          project: target.project,
          soonestDaysToExpiry: soonestDays(certificates),
          certificates,
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "r2_usage",
    "R2 usage per bucket (storage GB-month, Class A/B operations, egress) and the estimated monthly cost in USD from the documented pricing minus the account-wide free allowance. Needs CLOUDFLARE_ACCOUNT_ID and Account Analytics Read. Missing days make the estimate unknown.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-10-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        if (!config.features.r2) throw new Error("r2 is disabled: add r2 to CLOUDFLARE_FEATURES (requires CLOUDFLARE_ACCOUNT_ID)");
        const range = parseRange(from, to);
        const r2 = await fetchR2(client, config.accountId, monthWindows(range.from, range.to), today());
        const built = buildR2Series({ range, today: today(), bucketConfig: config.r2Buckets, r2 });
        const problems = [...r2.months.values()].flatMap((month) =>
          Object.entries(month.datasets)
            .filter(([, state]) => state.problem !== null || state.truncatedDays.size > 0)
            .map(([name, state]) =>
              state.problem !== null
                ? `${month.key} ${name}: ${state.problem}`
                : `${month.key} ${name}: row limit reached on ${state.truncatedDays.size} days, values are unknown`
            )
        );
        return truncatedResult({
          from: range.from,
          to: range.to,
          pricing: R2_PRICING,
          infrequentAccessDetected: r2.iaDetected,
          months: [...built.estimates].map(([month, estimate]) =>
            estimate === null
              ? { month, storageGbMonth: null, estimateUsd: null, buckets: [], completeness: "unknown" }
              : {
                  month,
                  estimateUsd: estimate.totalCostUsd,
                  storageGbMonth: estimate.totalGbMonth,
                  daysCounted: estimate.days,
                  completeness: estimate.partial ? "partial" : "complete",
                  buckets: [...estimate.buckets].map(([bucket, value]) => ({ bucket, ...value })),
                }
          ),
          series: built.series,
          unclassifiedOperationTypes: built.unclassifiedCount,
          droppedRows: built.droppedRows,
          unreadableRows: built.unreadableRows,
          problems,
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "billing_summary",
    "Plan, monthly price in USD and renewal of each configured zone subscription, plus the account subscriptions when CLOUDFLARE_ACCOUNT_ID is set. Needs Billing Read; an unreadable item is reported with the error class only.",
    {},
    async () => {
      try {
        requireFeature("subscriptions");
      } catch (error) {
        return failure(error);
      }
      const nowMs = now().getTime();
      const zones = [];
      for (const zone of config.zones) {
        try {
          const subscription = describeSubscription(await fetchZoneSubscription(client, zone.zoneTag), nowMs);
          zones.push({ zone: zone.zoneTag, project: zone.project, ...subscription });
        } catch (error) {
          zones.push({ zone: zone.zoneTag, project: zone.project, error: classifyError(error, "subscription") });
        }
      }
      let account = null;
      if (config.accountId !== null) {
        try {
          account = summarizeAccountSubscriptions(await fetchAccountSubscriptions(client, config.accountId), nowMs);
        } catch (error) {
          account = { error: classifyError(error, "account subscriptions") };
        }
      }
      return textResult({ zones, account });
    }
  );

  server.tool(
    "security_events",
    "Aggregated security event counts of a configured zone by action and source (firewallEventsAdaptiveGroups only: no IPs, user agents or query strings). History is limited to the last 30 days.",
    {
      zone: ZONE_ARG,
      from: z.string().describe("Start date (ISO, e.g., 2026-11-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ zone, from, to }) => {
      try {
        requireFeature("security");
        const target = configuredZone(zone);
        const window = adaptiveQuery(parseRange(from, to));
        const fetched = await fetchSecurityEvents(client, target.zoneTag, window.query.from, window.query.to);
        const { groups, dropped, unreadable } = aggregateSecurity(fetched.rows);
        return truncatedResult({
          zone: target.zoneTag,
          project: target.project,
          from: window.query.from,
          to: window.query.to,
          droppedRows: dropped,
          unreadableRows: unreadable,
          cappedDays: fetched.cappedDays.size,
          groups: [...groups.values()].map((group) => ({
            action: group.action,
            source: group.source,
            total: fetched.cappedDays.size > 0 ? null : sumNullable([...group.days.values()].flat()),
            days: [...group.days].map(([date, counts]) => ({ date, count: fetched.cappedDays.has(date) ? null : sumNullable(counts) })),
          })),
        });
      } catch (error) {
        return failure(error);
      }
    }
  );
}
