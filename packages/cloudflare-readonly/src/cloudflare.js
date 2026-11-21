import { CloudflareApiError, isAuthError } from "./client.js";
import { messageOf, monthWindows, sumNullable } from "./util.js";
import { countOf, enumValue, isBadNumber, normalizeHostname, planClass, validDay, ZONE_STATUSES } from "./validate.js";

export const TRAFFIC_QUERY = `query ZoneTraffic($zoneTag: string, $from: string, $to: string) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      httpRequests1dGroups(limit: 10000, orderBy: [date_ASC], filter: { date_geq: $from, date_leq: $to }) {
        dimensions { date }
        sum { requests cachedRequests pageViews bytes threats }
        uniq { uniques }
      }
    }
  }
}`;

export const TRAFFIC_METRICS = [
  { metric: "requests", field: "requests", unit: "requests" },
  { metric: "cached_requests", field: "cachedRequests", unit: "requests" },
  { metric: "page_views", field: "pageViews", unit: "pageviews" },
  { metric: "unique_visitors_daily_sum", field: "uniques", unit: "visitors" },
  { metric: "threats", field: "threats", unit: "threats" },
  { metric: "bytes", field: "bytes", unit: "bytes" },
];

function hasUnreadableNumber(row) {
  return [row.sum?.requests, row.sum?.cachedRequests, row.sum?.pageViews, row.sum?.bytes, row.sum?.threats, row.uniq?.uniques].some(isBadNumber);
}

function toDay(row) {
  return {
    date: row.dimensions?.date ?? null,
    requests: countOf(row.sum?.requests),
    cachedRequests: countOf(row.sum?.cachedRequests),
    pageViews: countOf(row.sum?.pageViews),
    uniques: countOf(row.uniq?.uniques),
    threats: countOf(row.sum?.threats),
    bytes: countOf(row.sum?.bytes),
  };
}

export async function fetchZone(client, zoneTag) {
  const zone = await client.get(`/zones/${encodeURIComponent(zoneTag)}`);
  return {
    zoneTag,
    name: normalizeHostname(zone?.name),
    status: zone?.status === undefined || zone?.status === null ? null : enumValue(zone.status, ZONE_STATUSES),
    plan: zone?.plan?.name === undefined || zone?.plan?.name === null ? null : planClass(zone.plan.name),
  };
}

export async function fetchTraffic(client, zoneTag, from, to) {
  const windows = monthWindows(from, to);
  const days = [];
  const failed = [];
  const loaded = [];
  let invalidRows = 0;
  let unreadableRows = 0;
  for (let index = 0; index < windows.length; index++) {
    const window = windows[index];
    try {
      const data = await client.graphql(TRAFFIC_QUERY, { zoneTag, from: window.from, to: window.to });
      const zone = data?.viewer?.zones?.[0];
      if (!zone) {
        throw new CloudflareApiError("zone not returned by the analytics API: unknown zone or token without access");
      }
      const all = zone.httpRequests1dGroups ?? [];
      const rows = all.filter((row) => validDay(row.dimensions?.date));
      invalidRows += all.length - rows.length;
      unreadableRows += rows.filter(hasUnreadableNumber).length;
      days.push(...rows.map(toDay));
      loaded.push({ ...window, rowCount: rows.length });
    } catch (error) {
      const message = messageOf(error, client.secrets ?? []);
      if (isAuthError(error)) {
        for (const rest of windows.slice(index)) failed.push({ ...rest, message });
        break;
      }
      failed.push({ ...window, message });
    }
  }
  days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { windows, days, loaded, failed, invalidRows, unreadableRows };
}

export const TRAFFIC_FIELDS = ["requests", "cachedRequests", "pageViews", "uniques", "threats", "bytes"];

export function sumDays(days) {
  const totals = { requests: 0, cachedRequests: 0, pageViews: 0, uniques: 0, threats: 0, bytes: 0 };
  for (const key of Object.keys(totals)) totals[key] = sumNullable(days.map((day) => day[key]));
  return totals;
}
