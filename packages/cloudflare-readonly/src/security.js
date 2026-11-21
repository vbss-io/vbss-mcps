import { CloudflareApiError } from "./client.js";
import { dailyPoints, fetchCapped, sumNullable } from "./util.js";
import { ACTIONS, countOf, enumValue, isBadNumber, SOURCES, validDay } from "./validate.js";

export const SECURITY_ROW_LIMIT = 10000;

export const SECURITY_QUERY = `query SecurityEvents($zoneTag: string, $from: Date, $to: Date) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      firewallEventsAdaptiveGroups(limit: ${SECURITY_ROW_LIMIT}, filter: { date_geq: $from, date_leq: $to }) {
        count
        dimensions { date action source }
      }
    }
  }
}`;

export function fetchSecurityEvents(client, zoneTag, from, to) {
  return fetchCapped(
    async (rowFrom, rowTo) => {
      const data = await client.graphql(SECURITY_QUERY, { zoneTag, from: rowFrom, to: rowTo });
      const zone = data?.viewer?.zones?.[0];
      if (!zone) {
        throw new CloudflareApiError("zone not returned by the analytics API", { status: 200, code: "not_returned" });
      }
      return zone.firewallEventsAdaptiveGroups ?? [];
    },
    from,
    to,
    SECURITY_ROW_LIMIT
  );
}

export function aggregateSecurity(rows) {
  const groups = new Map();
  const days = new Set();
  let dropped = 0;
  let unreadable = 0;
  for (const row of rows) {
    const day = row.dimensions?.date;
    if (!validDay(day)) {
      dropped += 1;
      continue;
    }
    days.add(day);
    if (isBadNumber(row.count)) unreadable += 1;
    const action = enumValue(row.dimensions?.action, ACTIONS);
    const source = enumValue(row.dimensions?.source, SOURCES);
    const key = `${action}|${source}`;
    if (!groups.has(key)) groups.set(key, { action, source, days: new Map() });
    const group = groups.get(key);
    if (!group.days.has(day)) group.days.set(day, []);
    group.days.get(day).push(countOf(row.count));
  }
  return { groups, days, dropped, unreadable };
}

export function buildSecuritySeries({ zone, range, today, earliest, fetched }) {
  const { groups, days, dropped, unreadable } = aggregateSecurity(fetched.rows);
  const series = [...groups.keys()].sort().map((key) => {
    const group = groups.get(key);
    return {
      metric: "security_events",
      unit: "events",
      dimensions: { project: zone.project, zone: zone.zoneTag, action: group.action, source: group.source },
      points: dailyPoints(range, { earliest, today }, (day) => {
        if (!days.has(day)) return null;
        const capped = fetched.cappedDays.has(day);
        if (!group.days.has(day)) return capped ? null : { value: 0, partial: false };
        return { value: sumNullable(group.days.get(day)), partial: capped };
      }),
    };
  });
  return { series, cappedDays: fetched.cappedDays.size, droppedRows: dropped, unreadableRows: unreadable };
}

export function securityPlaceholderSeries({ zone, range, today, earliest }) {
  return [
    {
      metric: "security_events",
      unit: "events",
      dimensions: { project: zone.project, zone: zone.zoneTag, action: "unknown", source: "unknown" },
      points: dailyPoints(range, { earliest, today }, () => null),
    },
  ];
}
