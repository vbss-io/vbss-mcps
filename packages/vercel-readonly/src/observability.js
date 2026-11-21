import { VercelApiError } from "./client.js";
import { addDays, dayOfTimestamp, daysInRange, errorClass, isGateError, maxDay, minDay, safeId } from "./util.js";

export const QUERY_PATH = "/v2/observability/query";
export const RETENTION_DAYS = 30;
export const REJECTION_TTL_MS = 6 * 3600 * 1000;
export const ACCESS_TTL_MS = 3600 * 1000;
const DAY_SECONDS = 86400;

export const GRANULARITY_SHAPES = [{ bucketSeconds: DAY_SECONDS }];
export const COUNT_AGGREGATIONS = ["sum", "count"];

export const METRICS = [
  { name: "function_invocations", metric: "vercel.function_invocation.count", unit: "invocations", group: "core", kind: "count", filter: "environment eq 'production'" },
  { name: "function_errors_5xx", metric: "vercel.function_invocation.count", unit: "invocations", group: "core", kind: "count", filter: "environment eq 'production' and httpStatus ge 500" },
  { name: "fast_data_transfer_out", metric: "vercel.request.fdt_out_bytes", unit: "bytes", group: "core", kind: "bytes", filter: "environment eq 'production'" },
  { name: "web_vitals_lcp_p75_ms", metric: "vercel.speed_insights.lcp_ms", unit: "ms", group: "speed", kind: "p75", filter: null },
  { name: "web_vitals_inp_p75_ms", metric: "vercel.speed_insights.inp_ms", unit: "ms", group: "speed", kind: "p75", filter: null },
  { name: "web_vitals_cls_p75", metric: "vercel.speed_insights.cls", unit: "score", group: "speed", kind: "p75", filter: null },
  { name: "web_vitals_ttfb_p75_ms", metric: "vercel.speed_insights.ttfb_ms", unit: "ms", group: "speed", kind: "p75", filter: null },
];

const shapes = new WeakMap();
const groupResults = new WeakMap();

export function observabilityShape(client) {
  return shapes.get(client) ?? null;
}

function toIso(day) {
  return `${day}T00:00:00.000Z`;
}

export function aggregationFor(spec, shape) {
  if (spec.kind === "p75") return "p75";
  if (spec.kind === "bytes") return "sum";
  return shape.countAggregation;
}

export function buildQueryBody({ ownerId, projectId, spec, shape, from, to }) {
  return {
    metric: spec.metric,
    scope: { ownerId, projectIds: [projectId] },
    aggregation: aggregationFor(spec, shape),
    ...(spec.filter === null ? {} : { filter: spec.filter }),
    granularity: shape.granularity,
    startTime: toIso(from),
    limit: daysInRange(from, to).length,
    endTime: toIso(addDays(to, 1)),
    bucketTimezone: "UTC",
  };
}

function timestampDay(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString().slice(0, 10);
  }
  return dayOfTimestamp(value);
}

function rowValue(row, aggregation) {
  for (const key of ["value", aggregation, "sum", "count", "p75"]) {
    if (typeof row?.[key] === "number" && Number.isFinite(row[key])) return row[key];
  }
  return null;
}

function shapeError() {
  return new VercelApiError("unrecognized response shape (observability)", { status: 200 });
}

export function parseObservabilityRows(response, aggregation, kind = "count") {
  const candidates = [response, response?.data, response?.rows, response?.results, response?.series];
  const rows = candidates.find((candidate) => Array.isArray(candidate));
  if (rows === undefined) throw shapeError();
  const perDay = new Map();
  for (const row of rows) {
    const day = timestampDay(row?.timestamp ?? row?.time ?? row?.bucket);
    if (day === null) throw shapeError();
    const values = perDay.get(day) ?? [];
    values.push(rowValue(row, aggregation));
    perDay.set(day, values);
  }
  const byDay = new Map();
  const subDaily = new Set();
  for (const [day, values] of perDay) {
    if (values.some((value) => value === null)) byDay.set(day, null);
    else if (kind === "p75" && values.length > 1) {
      byDay.set(day, null);
      subDaily.add(day);
    } else byDay.set(day, values.reduce((sum, value) => sum + value, 0));
  }
  return { byDay, subDaily, rowCount: rows.length };
}

async function runQuery(client, args) {
  const body = buildQueryBody(args);
  const response = await client.post(QUERY_PATH, body);
  return parseObservabilityRows(response, body.aggregation, args.spec.kind);
}

export async function resolveOwnerId(client, config) {
  if (config.teamId !== null) return config.teamId;
  const result = await client.get("/v2/user");
  const id = safeId(result?.user?.id);
  if (id === null) throw new VercelApiError("unrecognized response shape (account)", { status: 200 });
  return id;
}

function cachedResult(client, group, nowMs) {
  const entry = groupResults.get(client)?.get(group);
  return entry !== undefined && nowMs < entry.until ? entry.result : null;
}

function remember(client, group, result, until) {
  const map = groupResults.get(client) ?? new Map();
  map.set(group, { result, until });
  groupResults.set(client, map);
  return result;
}

async function probeGroup(client, { ownerId, projectId, group, today, nowMs }) {
  const cached = cachedResult(client, group, nowMs);
  if (cached !== null) return cached;
  const known = shapes.get(client);
  const spec = METRICS.find((item) => item.group === group);
  const candidates = known
    ? [known]
    : GRANULARITY_SHAPES.flatMap((granularity) => COUNT_AGGREGATIONS.map((countAggregation) => ({ granularity, countAggregation })));
  let reason = "unrecognized request shape (observability)";
  for (const shape of candidates) {
    try {
      await runQuery(client, { ownerId, projectId, spec: { ...spec, filter: null }, shape, from: addDays(today, -1), to: addDays(today, -1) });
      shapes.set(client, shape);
      return remember(client, group, { available: true, reason: null }, Infinity);
    } catch (error) {
      if (isGateError(error)) {
        return remember(client, group, { available: false, reason: errorClass(error, `observability ${group}`) }, nowMs + ACCESS_TTL_MS);
      }
      if (error.status === 200) reason = errorClass(error, `observability ${group}`);
      else if (error.status === 429 || error.status >= 500 || error.status === null) {
        return { available: false, reason: errorClass(error, `observability ${group}`) };
      }
    }
  }
  const result = { available: false, reason };
  return known ? result : remember(client, group, result, nowMs + REJECTION_TTL_MS);
}

export async function probeObservability(client, { now = new Date(), ...args }) {
  const nowMs = now.getTime();
  const core = await probeGroup(client, { ...args, group: "core", nowMs });
  const speed = await probeGroup(client, { ...args, group: "speed", nowMs });
  return { core, speed };
}

function unknownPoints(days) {
  return days.map((day) => ({ from: day, to: day, value: null, completeness: "unknown" }));
}

function metricPoints(days, today, retentionStart, result, kind, limit) {
  const trusted = result.rowCount < limit;
  return days.map((day) => {
    if (day < retentionStart || day > today) return { from: day, to: day, value: null, completeness: "unknown" };
    const value = result.byDay.has(day) ? result.byDay.get(day) : kind === "p75" || !trusted ? null : 0;
    if (value === null) return { from: day, to: day, value: null, completeness: "unknown" };
    return { from: day, to: day, value, completeness: day === today ? "partial" : "complete" };
  });
}

function unknownAll(resolved, days) {
  return resolved.flatMap((item) =>
    METRICS.map((spec) => ({
      metric: spec.name,
      unit: spec.unit,
      dimensions: { project: item.entry.project, vercelProject: item.entry.key },
      points: unknownPoints(days),
    }))
  );
}

export async function collectObservabilitySeries({ client, config, resolved, unresolved = [], range, today, notes, now = new Date() }) {
  const days = daysInRange(range.from, range.to);
  const missing = unknownAll(unresolved.map((entry) => ({ entry })), days);
  if (resolved.length === 0) return missing;
  let ownerId;
  try {
    ownerId = await resolveOwnerId(client, config);
  } catch (error) {
    notes.push(`observability unavailable: ${errorClass(error, "account")}`);
    return [...unknownAll(resolved, days), ...missing];
  }
  const probe = await probeObservability(client, { ownerId, projectId: resolved[0].id ?? resolved[0].entry.key, today, now });
  const groups = { core: probe.core, speed: probe.speed };
  for (const [group, state] of Object.entries(groups)) {
    if (!state.available) notes.push(`observability ${group} metrics unavailable: ${state.reason}`);
  }
  const shape = shapes.get(client);
  const retentionStart = addDays(today, -RETENTION_DAYS);
  const from = maxDay(range.from, retentionStart);
  const to = minDay(range.to, today);
  const series = [];
  for (const item of resolved) {
    const projectId = item.id ?? item.entry.key;
    const label = `${item.entry.key}/${item.entry.project}`;
    const dimensions = { project: item.entry.project, vercelProject: item.entry.key };
    for (const spec of METRICS) {
      const make = (points) => series.push({ metric: spec.name, unit: spec.unit, dimensions, points });
      if (!groups[spec.group].available) {
        make(unknownPoints(days));
        continue;
      }
      if (spec.kind === "bytes" && shape.countAggregation !== "sum") {
        notes.push(`${label}: ${spec.name} unavailable: sum aggregation not accepted (observability)`);
        make(unknownPoints(days));
        continue;
      }
      let result = { byDay: new Map(), subDaily: new Set(), rowCount: 0 };
      const limit = from <= to ? daysInRange(from, to).length : 0;
      if (from <= to) {
        try {
          result = await runQuery(client, { ownerId, projectId, spec, shape, from, to });
        } catch (error) {
          notes.push(`${label}: ${spec.name} failed: ${errorClass(error, "observability")}`);
          make(unknownPoints(days));
          continue;
        }
      }
      if (result.subDaily.size > 0) notes.push(`${label}: ${spec.name} returned sub-daily rows for ${result.subDaily.size} day(s), those days are unknown`);
      const points = metricPoints(days, today, retentionStart, result, spec.kind, limit);
      if (spec.kind !== "p75" && result.rowCount >= limit && limit > 0 && points.some((point, index) => point.value === null && days[index] >= from && days[index] <= to)) {
        notes.push(`${label}: ${spec.name} returned ${result.rowCount} rows for a limit of ${limit}, days missing from the response are unknown`);
      }
      make(points);
    }
  }
  if (Object.values(groups).some((state) => state.available)) {
    notes.push(`observability: production data, UTC days, ${RETENTION_DAYS}-day retention, older days are unknown`);
  }
  return [...series, ...missing];
}
