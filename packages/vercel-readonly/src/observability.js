import { VercelApiError } from "./client.js";
import { addDays, daysInRange, errorClass, isGateError, maxDay, minDay } from "./util.js";

export const QUERY_PATH = "/v2/observability/query";
export const RETENTION_DAYS = 30;
const DAY_SECONDS = 86400;

export const GRANULARITY_SHAPES = [{ bucketSeconds: DAY_SECONDS }, { days: 1 }, { value: 1, unit: "day" }];
export const COUNT_AGGREGATIONS = ["sum", "count"];

export const METRICS = [
  { name: "function_invocations", metric: "vercel.function_invocation.count", unit: "invocations", group: "core", kind: "count", filter: "environment eq 'production'" },
  { name: "function_errors_5xx", metric: "vercel.function_invocation.count", unit: "invocations", group: "core", kind: "count", filter: "environment eq 'production' and httpStatus ge 500" },
  { name: "fast_data_transfer_out", metric: "vercel.request.fdt_out_bytes", unit: "bytes", group: "core", kind: "count", filter: "environment eq 'production'" },
  { name: "web_vitals_lcp_p75_ms", metric: "vercel.speed_insights.lcp_ms", unit: "ms", group: "speed", kind: "p75", filter: null },
  { name: "web_vitals_inp_p75_ms", metric: "vercel.speed_insights.inp_ms", unit: "ms", group: "speed", kind: "p75", filter: null },
  { name: "web_vitals_cls_p75", metric: "vercel.speed_insights.cls", unit: "score", group: "speed", kind: "p75", filter: null },
  { name: "web_vitals_ttfb_p75_ms", metric: "vercel.speed_insights.ttfb_ms", unit: "ms", group: "speed", kind: "p75", filter: null },
];

const shapes = new WeakMap();

export function observabilityShape(client) {
  return shapes.get(client) ?? null;
}

function toIso(day) {
  return `${day}T00:00:00.000Z`;
}

export function buildQueryBody({ ownerId, projectId, spec, shape, from, to }) {
  const aggregation = spec.kind === "p75" ? "p75" : shape.countAggregation;
  return {
    metric: spec.metric,
    scope: { ownerId, projectIds: [projectId] },
    aggregation,
    ...(spec.filter === null ? {} : { filter: spec.filter }),
    granularity: shape.granularity,
    startTime: toIso(from),
    endTime: toIso(addDays(to, 1)),
    bucketTimezone: "UTC",
  };
}

function timestampDay(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString().slice(0, 10);
  }
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString().slice(0, 10);
  return null;
}

function rowValue(row, aggregation) {
  for (const key of ["value", aggregation, "sum", "count", "p75"]) {
    if (typeof row?.[key] === "number" && Number.isFinite(row[key])) return row[key];
  }
  return null;
}

export function parseObservabilityRows(response, aggregation) {
  const candidates = [response, response?.data, response?.rows, response?.results, response?.series];
  const rows = candidates.find((candidate) => Array.isArray(candidate));
  if (rows === undefined) {
    throw new VercelApiError("unrecognized response shape (observability)", { status: 200 });
  }
  const byDay = new Map();
  for (const row of rows) {
    const day = timestampDay(row?.timestamp ?? row?.time ?? row?.bucket);
    if (day === null) {
      throw new VercelApiError("unrecognized response shape (observability)", { status: 200 });
    }
    byDay.set(day, rowValue(row, aggregation));
  }
  return byDay;
}

async function runQuery(client, args) {
  const body = buildQueryBody(args);
  const response = await client.post(QUERY_PATH, body);
  return parseObservabilityRows(response, body.aggregation);
}

export async function resolveOwnerId(client, config) {
  if (config.teamId !== null) return config.teamId;
  const result = await client.get("/v2/user");
  const id = result?.user?.id;
  if (typeof id !== "string" || id === "") throw new VercelApiError("unrecognized response shape (account)", { status: 200 });
  return id;
}

async function probeGroup(client, { ownerId, projectId, group, today }) {
  const spec = METRICS.find((item) => item.group === group);
  const known = shapes.get(client);
  const candidates = known
    ? [known]
    : GRANULARITY_SHAPES.flatMap((granularity) => COUNT_AGGREGATIONS.map((countAggregation) => ({ granularity, countAggregation })));
  let reason = "unrecognized request shape (observability)";
  for (const shape of candidates) {
    try {
      await runQuery(client, { ownerId, projectId, spec: { ...spec, filter: null }, shape, from: addDays(today, -1), to: addDays(today, -1) });
      shapes.set(client, shape);
      return { available: true, reason: null };
    } catch (error) {
      if (isGateError(error)) return { available: false, reason: errorClass(error, `observability ${group}`) };
      if (error.status === 200) reason = error.message;
      else if (error.status === 429 || error.status >= 500 || error.status === null) return { available: false, reason: errorClass(error, `observability ${group}`) };
    }
  }
  return { available: false, reason };
}

export async function probeObservability(client, args) {
  const core = await probeGroup(client, { ...args, group: "core" });
  const speed = await probeGroup(client, { ...args, group: "speed" });
  return { core, speed };
}

function metricPoints(days, today, retentionStart, byDay, kind) {
  return days.map((day) => {
    if (day < retentionStart || day > today) return { from: day, to: day, value: null, completeness: "unknown" };
    const value = byDay.has(day) ? byDay.get(day) : kind === "count" ? 0 : null;
    if (value === null) return { from: day, to: day, value: null, completeness: "unknown" };
    return { from: day, to: day, value, completeness: day === today ? "partial" : "complete" };
  });
}

export async function collectObservabilitySeries({ client, config, resolved, range, today, notes }) {
  if (resolved.length === 0) return [];
  let ownerId;
  try {
    ownerId = await resolveOwnerId(client, config);
  } catch (error) {
    notes.push(`observability unavailable: ${errorClass(error, "account")}`);
    return [];
  }
  const probe = await probeObservability(client, { ownerId, projectId: resolved[0].id ?? resolved[0].entry.key, today });
  const groups = { core: probe.core, speed: probe.speed };
  for (const [group, state] of Object.entries(groups)) {
    if (!state.available) notes.push(`observability ${group} metrics unavailable: ${state.reason}`);
  }
  const shape = shapes.get(client);
  if (shape === undefined) return [];
  const retentionStart = addDays(today, -RETENTION_DAYS);
  const from = maxDay(range.from, retentionStart);
  const to = minDay(range.to, today);
  const days = daysInRange(range.from, range.to);
  const series = [];
  for (const item of resolved) {
    const projectId = item.id ?? item.entry.key;
    const dimensions = { project: item.entry.project, vercelProject: item.entry.key };
    for (const spec of METRICS) {
      if (!groups[spec.group].available) continue;
      let byDay = new Map();
      let failed = false;
      if (from <= to) {
        try {
          byDay = await runQuery(client, { ownerId, projectId, spec, shape, from, to });
        } catch (error) {
          failed = true;
          notes.push(`${item.entry.key}/${item.entry.project}: ${spec.name} failed: ${errorClass(error, "observability")}`);
        }
      }
      const points = failed
        ? days.map((day) => ({ from: day, to: day, value: null, completeness: "unknown" }))
        : metricPoints(days, today, retentionStart, byDay, spec.kind);
      series.push({ metric: spec.name, unit: spec.unit, dimensions, points });
    }
  }
  if (series.length > 0) notes.push(`observability: production data, UTC days, ${RETENTION_DAYS}-day retention, older days are unknown`);
  return series;
}
