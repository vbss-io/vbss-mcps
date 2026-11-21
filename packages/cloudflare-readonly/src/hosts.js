import { CloudflareApiError } from "./client.js";
import { projectForHost, UNMAPPED_PROJECT } from "./config.js";
import { classifyError, dailyPoints, fetchCapped, ratioOf, sumNullable } from "./util.js";
import { countOf, INVALID_HOST, isBadNumber, normalizeHostname, validDay, withinZone } from "./validate.js";

export const HOST_ROW_LIMIT = 10000;
export const UNMAPPED_HOST_LIMIT = 10;
export const OTHER_UNMAPPED_HOST = "(other unmapped)";
export const CACHED_STATUSES = new Set(["hit", "stale", "revalidated", "updating"]);

export const HOST_STATUS_QUERY = `query HostTraffic($zoneTag: string, $from: Date, $to: Date) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      httpRequestsAdaptiveGroups(limit: ${HOST_ROW_LIMIT}, filter: { date_geq: $from, date_leq: $to, requestSource: "eyeball" }) {
        count
        dimensions { date clientRequestHTTPHost edgeResponseStatus }
        sum { edgeResponseBytes visits }
      }
    }
  }
}`;

export const HOST_CACHE_QUERY = `query HostCache($zoneTag: string, $from: Date, $to: Date) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      httpRequestsAdaptiveGroups(limit: ${HOST_ROW_LIMIT}, filter: { date_geq: $from, date_leq: $to, requestSource: "eyeball" }) {
        count
        dimensions { date clientRequestHTTPHost cacheStatus }
      }
    }
  }
}`;

export const HOST_METRICS = [
  { metric: "host_requests", unit: "requests", field: "requests" },
  { metric: "host_bytes", unit: "bytes", field: "bytes" },
  { metric: "host_visits", unit: "visits", field: "visits" },
  { metric: "host_requests_4xx", unit: "requests", field: "r4xx" },
  { metric: "host_requests_5xx", unit: "requests", field: "r5xx" },
  { metric: "host_requests_52x", unit: "requests", field: "r52x" },
  { metric: "host_ratio_4xx", unit: "ratio", field: "ratio4xx" },
  { metric: "host_ratio_5xx", unit: "ratio", field: "ratio5xx" },
  { metric: "host_ratio_52x", unit: "ratio", field: "ratio52x" },
  { metric: "host_cache_hit_ratio", unit: "ratio", field: "cacheRatio" },
];

function queryRows(client, queryText, zoneTag) {
  return async (from, to) => {
    const data = await client.graphql(queryText, { zoneTag, from, to });
    const zone = data?.viewer?.zones?.[0];
    if (!zone) {
      throw new CloudflareApiError("zone not returned by the analytics API", { status: 200, code: "not_returned" });
    }
    return zone.httpRequestsAdaptiveGroups ?? [];
  };
}

export async function fetchHostTraffic(client, zoneTag, from, to) {
  const status = await fetchCapped(queryRows(client, HOST_STATUS_QUERY, zoneTag), from, to, HOST_ROW_LIMIT);
  let cache = { rows: null, cappedDays: new Set() };
  let cacheProblem = null;
  try {
    cache = await fetchCapped(queryRows(client, HOST_CACHE_QUERY, zoneTag), from, to, HOST_ROW_LIMIT);
  } catch (error) {
    cacheProblem = classifyError(error, "httpRequestsAdaptiveGroups cacheStatus");
  }
  return {
    rows: status.rows,
    cappedDays: status.cappedDays,
    cacheRows: cache.rows,
    cacheCappedDays: cache.cappedDays,
    cacheProblem,
  };
}

export function createHostResolver(rows, hostConfig, zoneName) {
  const invalid = new Set();
  const validated = (row) => {
    const raw = row.dimensions?.clientRequestHTTPHost;
    const host = normalizeHostname(raw);
    const accepted =
      host !== null && (zoneName === null ? projectForHost(hostConfig, host) !== UNMAPPED_PROJECT : withinZone(host, zoneName));
    if (accepted) return host;
    invalid.add(String(raw));
    return INVALID_HOST;
  };
  const totals = new Map();
  for (const row of rows) {
    if (!validDay(row.dimensions?.date)) continue;
    const host = validated(row);
    if (host === INVALID_HOST || projectForHost(hostConfig, host) !== UNMAPPED_PROJECT) continue;
    totals.set(host, (totals.get(host) ?? 0) + (countOf(row.count) ?? 0));
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const kept = new Set(ranked.slice(0, UNMAPPED_HOST_LIMIT).map(([host]) => host));
  return {
    resolve(row) {
      const host = validated(row);
      return totals.has(host) && !kept.has(host) ? OTHER_UNMAPPED_HOST : host;
    },
    unmappedCount: totals.size,
    invalidCount: () => invalid.size,
  };
}

function statusClass(status) {
  if (!Number.isFinite(status)) return null;
  return { four: status >= 400 && status < 500, five: status >= 500 && status < 600, fiftyTwo: status >= 520 && status < 530 };
}

function entryFor(map, host, day) {
  if (!map.has(host)) map.set(host, new Map());
  const days = map.get(host);
  if (!days.has(day)) {
    days.set(day, { counts: [], bytes: [], visits: [], four: [], five: [], fiftyTwo: [], classKnown: true });
  }
  return days.get(day);
}

export function aggregateHostRows(rows, resolve) {
  const hosts = new Map();
  const zoneDays = new Set();
  let dropped = 0;
  let unreadable = 0;
  for (const row of rows) {
    const day = row.dimensions?.date;
    if (!validDay(day)) {
      dropped += 1;
      continue;
    }
    zoneDays.add(day);
    if ([row.count, row.sum?.edgeResponseBytes, row.sum?.visits].some(isBadNumber)) unreadable += 1;
    const entry = entryFor(hosts, resolve(row), day);
    const count = countOf(row.count);
    const klass = statusClass(row.dimensions?.edgeResponseStatus);
    entry.counts.push(count);
    entry.bytes.push(countOf(row.sum?.edgeResponseBytes));
    entry.visits.push(countOf(row.sum?.visits));
    if (klass === null) entry.classKnown = false;
    entry.four.push(klass?.four ? count : 0);
    entry.five.push(klass?.five ? count : 0);
    entry.fiftyTwo.push(klass?.fiftyTwo ? count : 0);
  }
  return { hosts, zoneDays, dropped, unreadable };
}

export function aggregateCacheRows(rows, resolve) {
  const hosts = new Map();
  const zoneDays = new Set();
  for (const row of rows) {
    const day = row.dimensions?.date;
    if (!validDay(day)) continue;
    zoneDays.add(day);
    const host = resolve(row);
    if (!hosts.has(host)) hosts.set(host, new Map());
    const days = hosts.get(host);
    if (!days.has(day)) days.set(day, { total: [], cached: [] });
    const entry = days.get(day);
    const count = countOf(row.count);
    entry.total.push(count);
    entry.cached.push(CACHED_STATUSES.has(String(row.dimensions?.cacheStatus ?? "").toLowerCase()) ? count : 0);
  }
  return { hosts, zoneDays };
}

function summarize(entry, cacheEntry) {
  const requests = sumNullable(entry.counts);
  const four = entry.classKnown ? sumNullable(entry.four) : null;
  const five = entry.classKnown ? sumNullable(entry.five) : null;
  const fiftyTwo = entry.classKnown ? sumNullable(entry.fiftyTwo) : null;
  return {
    requests,
    bytes: sumNullable(entry.bytes),
    visits: sumNullable(entry.visits),
    r4xx: four,
    r5xx: five,
    r52x: fiftyTwo,
    ratio4xx: ratioOf(four, requests),
    ratio5xx: ratioOf(five, requests),
    ratio52x: ratioOf(fiftyTwo, requests),
    cacheRatio: cacheEntry ? ratioOf(sumNullable(cacheEntry.cached), sumNullable(cacheEntry.total)) : null,
  };
}

const ZERO_DAY = { counts: [0], bytes: [0], visits: [0], four: [0], five: [0], fiftyTwo: [0], classKnown: true };

function aggregateTraffic(traffic, hostConfig, zoneName) {
  const resolver = createHostResolver(traffic.rows, hostConfig, zoneName);
  const status = aggregateHostRows(traffic.rows, resolver.resolve);
  const cache = traffic.cacheRows === null ? null : aggregateCacheRows(traffic.cacheRows, resolver.resolve);
  return { resolver, status, cache };
}

export function buildHostSeries({ zone, range, today, earliest, hostConfig, zoneName, traffic }) {
  const { resolver, status, cache } = aggregateTraffic(traffic, hostConfig, zoneName);
  const series = [];
  for (const host of [...status.hosts.keys()].sort()) {
    const project = projectForHost(hostConfig, host);
    const hostDays = status.hosts.get(host);
    const cacheDays = cache?.hosts.get(host);
    for (const metric of HOST_METRICS) {
      series.push({
        metric: metric.metric,
        unit: metric.unit,
        dimensions: { project, zone: zone.zoneTag, host },
        points: dailyPoints(range, { earliest, today }, (day) => {
          if (!status.zoneDays.has(day)) return null;
          const isCache = metric.field === "cacheRatio";
          if (isCache && cache === null) return null;
          if ((isCache ? traffic.cacheCappedDays : traffic.cappedDays).has(day)) return null;
          const values = summarize(hostDays.get(day) ?? ZERO_DAY, cacheDays?.get(day) ?? null);
          return { value: values[metric.field], partial: false };
        }),
      });
    }
  }
  return {
    series,
    unmappedCount: resolver.unmappedCount,
    invalidCount: resolver.invalidCount(),
    droppedRows: status.dropped,
    unreadableRows: status.unreadable,
    cappedDays: new Set([...traffic.cappedDays, ...traffic.cacheCappedDays]).size,
  };
}

export function hostDailyRows(traffic, hostConfig, zoneName) {
  const { resolver, status, cache } = aggregateTraffic(traffic, hostConfig, zoneName);
  const hosts = [...status.hosts.keys()].sort().map((host) => ({
    host,
    project: projectForHost(hostConfig, host),
    days: [...status.hosts.get(host).keys()].sort().map((date) => {
      const values = summarize(status.hosts.get(host).get(date), cache?.hosts.get(host)?.get(date) ?? null);
      const statusCapped = traffic.cappedDays.has(date);
      return {
        date,
        ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, statusCapped ? null : value])),
        cacheRatio: statusCapped || traffic.cacheCappedDays.has(date) ? null : values.cacheRatio,
      };
    }),
  }));
  return {
    hosts,
    invalidHostNames: resolver.invalidCount(),
    droppedRows: status.dropped,
    unreadableRows: status.unreadable,
    cappedDays: new Set([...traffic.cappedDays, ...traffic.cacheCappedDays]).size,
  };
}

export function hostPlaceholderSeries({ zone, range, today, earliest }) {
  return HOST_METRICS.map((metric) => ({
    metric: metric.metric,
    unit: metric.unit,
    dimensions: { project: zone.project, zone: zone.zoneTag, host: "unknown" },
    points: dailyPoints(range, { earliest, today }, () => null),
  }));
}
