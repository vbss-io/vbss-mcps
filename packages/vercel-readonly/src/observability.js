import { addDays, dayOfTimestamp, daysInRange, errorClass, isGateError, maxDay, minDay, safeId } from "./util.js";
import { Count, isValid, ObservabilityRow, shapeError } from "./schemas.js";

export const QUERY_PATH = "/v2/observability/query";
export const RETENTION_DAYS = 30;
export const REJECTION_TTL_MS = 6 * 3600 * 1000;
export const ACCESS_TTL_MS = 3600 * 1000;
const DAY_SECONDS = 86400;
const RESOURCE = "observability";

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

function shapeState(client) {
  return shapes.get(client) ?? { granularity: null, countAggregation: null };
}

export function observabilityShape(client) {
  const state = shapes.get(client);
  return state === undefined || state.granularity === null ? null : { ...state };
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
  if (typeof value === "number") {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString().slice(0, 10);
  }
  return dayOfTimestamp(value);
}

function locateRows(response) {
  if (Array.isArray(response)) return response;
  if (typeof response !== "object" || response === null || "error" in response) throw shapeError(RESOURCE);
  for (const key of ["data", "rows", "results", "series"]) {
    if (key in response) {
      if (Array.isArray(response[key])) return response[key];
      throw shapeError(RESOURCE);
    }
  }
  throw shapeError(RESOURCE);
}

function rowValue(row, aggregation, kind) {
  const schema = kind === "p75" ? Count.refine((value) => value > 0) : Count;
  for (const key of ["value", aggregation, "sum", "count", "p75"]) {
    if (row[key] !== undefined) return isValid(schema, row[key]) ? row[key] : null;
  }
  return null;
}

export function parseObservabilityRows(response, aggregation, kind = "count") {
  const rows = locateRows(response);
  const perDay = new Map();
  let undated = 0;
  for (const row of rows) {
    const parsed = ObservabilityRow.safeParse(row);
    if (!parsed.success) {
      undated += 1;
      continue;
    }
    const day = timestampDay(parsed.data.timestamp);
    const values = perDay.get(day) ?? [];
    values.push(rowValue(row, aggregation, kind));
    perDay.set(day, values);
  }
  if (rows.length > 0 && undated === rows.length) throw shapeError(RESOURCE);
  const byDay = new Map();
  const subDaily = new Set();
  let invalid = 0;
  for (const [day, values] of perDay) {
    if (values.some((value) => value === null)) {
      byDay.set(day, null);
      invalid += values.filter((value) => value === null).length;
    } else if (kind === "p75" && values.length > 1) {
      byDay.set(day, null);
      subDaily.add(day);
    } else {
      const total = values.reduce((sum, value) => sum + value, 0);
      byDay.set(day, total <= Number.MAX_SAFE_INTEGER ? total : null);
    }
  }
  return { byDay, subDaily, rowCount: rows.length, undated, invalid };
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
  if (id === null) throw shapeError("account");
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

function candidatesFor(group, state) {
  const granularities = state.granularity === null ? GRANULARITY_SHAPES : [state.granularity];
  if (group === "speed") return granularities.map((granularity) => ({ granularity, countAggregation: state.countAggregation }));
  const aggregations = state.countAggregation === null ? COUNT_AGGREGATIONS : [state.countAggregation];
  return granularities.flatMap((granularity) => aggregations.map((countAggregation) => ({ granularity, countAggregation })));
}

async function probeGroup(client, { ownerId, projectId, group, today, nowMs }) {
  const cached = cachedResult(client, group, nowMs);
  if (cached !== null) return cached;
  const state = shapeState(client);
  const spec = METRICS.find((item) => item.group === group);
  let reason = "unrecognized request shape (observability)";
  for (const shape of candidatesFor(group, state)) {
    try {
      await runQuery(client, { ownerId, projectId, spec: { ...spec, filter: null }, shape, from: addDays(today, -1), to: addDays(today, -1) });
      shapes.set(client, {
        granularity: shape.granularity,
        countAggregation: group === "core" ? shape.countAggregation : state.countAggregation,
      });
      return remember(client, group, { available: true, reason: null }, Infinity);
    } catch (error) {
      if (isGateError(error)) {
        return remember(client, group, { available: false, reason: errorClass(error, `${RESOURCE} ${group}`) }, nowMs + ACCESS_TTL_MS);
      }
      if (error.status === 200) reason = errorClass(error, `${RESOURCE} ${group}`);
      else if (error.status !== 400 && error.status !== 422) return { available: false, reason: errorClass(error, `${RESOURCE} ${group}`) };
    }
  }
  const result = { available: false, reason };
  return state.granularity === null ? remember(client, group, result, nowMs + REJECTION_TTL_MS) : result;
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

function metricPoints(days, today, retentionStart, result) {
  if (result.undated > 0) return unknownPoints(days);
  return days.map((day) => {
    const value = day < retentionStart || day > today || !result.byDay.has(day) ? null : result.byDay.get(day);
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
  const shape = shapeState(client);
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
      let result = { byDay: new Map(), subDaily: new Set(), rowCount: 0, undated: 0, invalid: 0 };
      if (from <= to) {
        try {
          result = await runQuery(client, { ownerId, projectId, spec, shape, from, to });
        } catch (error) {
          notes.push(`${label}: ${spec.name} failed: ${errorClass(error, RESOURCE)}`);
          make(unknownPoints(days));
          continue;
        }
      }
      const unreadable = result.undated + result.invalid;
      if (unreadable > 0) notes.push(`${label}: ${spec.name} had ${unreadable} unreadable rows, the affected days are unknown`);
      if (result.subDaily.size > 0) notes.push(`${label}: ${spec.name} returned sub-daily rows for ${result.subDaily.size} day(s), those days are unknown`);
      make(metricPoints(days, today, retentionStart, result));
    }
  }
  if (Object.values(groups).some((state) => state.available)) {
    notes.push(`observability: production data, UTC days, ${RETENTION_DAYS}-day retention, older days are unknown, days absent from a response are unknown (no range echo is documented)`);
  }
  return [...series, ...missing];
}

