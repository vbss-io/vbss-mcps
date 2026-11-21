import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildQueryBody,
  GRANULARITY_SHAPES,
  METRICS,
  observabilityShape,
  parseObservabilityRows,
  probeObservability,
  QUERY_PATH,
  resolveOwnerId,
} from "../src/observability.js";
import { collectSourceSnapshot } from "../src/source.js";
import { assertSnapshotShape, healthyRoute, json, makeContext, NOW, TEAM, TOKEN, vercelFail } from "./helpers.js";

const RANGE = { from: "2026-10-10", to: "2026-11-18" };
const ONE_PROJECT = [{ key: "web-app", project: "alpha" }];

function valueFor(body, day) {
  if (body.metric.includes("function_invocation") && /httpStatus/.test(body.filter ?? "")) return day === "2026-11-17" ? 2 : undefined;
  if (body.metric.includes("function_invocation")) return day === "2026-11-17" ? 100 : day === "2026-11-18" ? 40 : undefined;
  if (body.metric.includes("fdt_out_bytes")) return day === "2026-11-17" ? 5000 : undefined;
  if (body.metric.endsWith("lcp_ms")) return day === "2026-11-17" ? 1800 : undefined;
  if (body.metric.endsWith("cls")) return day === "2026-11-17" ? 0.05 : undefined;
  return undefined;
}

function rowsFor(body) {
  const rows = [];
  for (const day of ["2026-11-16", "2026-11-17", "2026-11-18"]) {
    const value = valueFor(body, day);
    if (value !== undefined) rows.push({ timestamp: `${day}T00:00:00.000Z`, [body.aggregation]: value });
  }
  return rows;
}

function acceptedShape(body, { granularity = { days: 1 }, countAggregation = "count" } = {}) {
  if (JSON.stringify(body.granularity) !== JSON.stringify(granularity)) return false;
  if (/function_invocation\.count|fdt_out_bytes/.test(body.metric)) return body.aggregation === countAggregation;
  return body.aggregation === "p75";
}

function obsRoute({ shape = {}, gate = {}, overrides = {} } = {}) {
  return (call) => {
    if (overrides[call.path]) return overrides[call.path](call);
    if (call.path === QUERY_PATH) {
      const body = call.body;
      const group = body.metric.startsWith("vercel.speed_insights") ? "speed" : "core";
      if (gate[group]) return gate[group]();
      if (!acceptedShape(body, shape)) return vercelFail(400, "bad shape", { code: "bad_request" });
      return json({ data: rowsFor(body) });
    }
    if (call.path === "/v7/deployments") return json({ deployments: [], pagination: { count: 0, next: null, prev: null } });
    return healthyRoute(call);
  };
}

function context(route, extra = {}) {
  return makeContext(route, { projects: ONE_PROJECT, features: new Set(["observability"]), ...extra });
}

function find(snapshot, metric) {
  return snapshot.series.find((item) => item.metric === metric);
}

test("snapshot detects the request shape and builds daily series per project", async () => {
  const ctx = context(obsRoute(), { teamId: TEAM });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  const names = snapshot.series.filter((item) => item.metric.startsWith("function_") || item.metric.startsWith("fast_") || item.metric.startsWith("web_vitals")).map((item) => item.metric).sort();
  assert.deepEqual(names, [
    "fast_data_transfer_out",
    "function_errors_5xx",
    "function_invocations",
    "web_vitals_cls_p75",
    "web_vitals_inp_p75_ms",
    "web_vitals_lcp_p75_ms",
    "web_vitals_ttfb_p75_ms",
  ]);
  assert.deepEqual(find(snapshot, "function_invocations").dimensions, { project: "alpha", vercelProject: "web-app" });
  const day = (metric, date) => find(snapshot, metric).points.find((point) => point.from === date);
  assert.deepEqual(day("function_invocations", "2026-11-17"), { from: "2026-11-17", to: "2026-11-17", value: 100, completeness: "complete" });
  assert.deepEqual(day("function_invocations", "2026-11-18"), { from: "2026-11-18", to: "2026-11-18", value: 40, completeness: "partial" });
  assert.equal(day("function_invocations", "2026-11-15").value, 0);
  assert.equal(day("function_errors_5xx", "2026-11-17").value, 2);
  assert.equal(day("fast_data_transfer_out", "2026-11-17").value, 5000);
  assert.equal(find(snapshot, "fast_data_transfer_out").unit, "bytes");
  assert.equal(day("web_vitals_lcp_p75_ms", "2026-11-17").value, 1800);
  assert.equal(day("web_vitals_cls_p75", "2026-11-17").value, 0.05);
  assert.equal(find(snapshot, "web_vitals_cls_p75").unit, "score");
  assert.deepEqual(day("web_vitals_inp_p75_ms", "2026-11-17"), { from: "2026-11-17", to: "2026-11-17", value: null, completeness: "unknown" });
  assert.deepEqual(day("web_vitals_lcp_p75_ms", "2026-11-15"), { from: "2026-11-15", to: "2026-11-15", value: null, completeness: "unknown" });
  assert.deepEqual(observabilityShape(ctx.client), { granularity: { days: 1 }, countAggregation: "count" });
  assert.ok(snapshot.notes.some((note) => /observability: production data, UTC days, 30-day retention/.test(note)));
});

test("only the observability query path is ever POSTed and the body carries scope, filter and UTC buckets", async () => {
  const ctx = context(obsRoute(), { teamId: TEAM });
  await collectSourceSnapshot(ctx, RANGE, NOW);
  const posts = ctx.calls.filter((call) => call.method === "POST");
  assert.ok(posts.length > 7);
  assert.ok(posts.every((call) => call.path === QUERY_PATH));
  assert.ok(ctx.calls.filter((call) => call.method !== "POST").every((call) => call.method === "GET"));
  assert.ok(posts.every((call) => call.query.teamId === TEAM));
  const errors = posts.find((call) => /httpStatus ge 500/.test(call.body.filter ?? ""));
  assert.equal(errors.body.filter, "environment eq 'production' and httpStatus ge 500");
  assert.deepEqual(errors.body.scope, { ownerId: TEAM, projectIds: ["prj_web-app"] });
  assert.equal(errors.body.bucketTimezone, "UTC");
  assert.equal(errors.body.startTime, "2026-10-19T00:00:00.000Z");
  assert.equal(errors.body.endTime, "2026-11-19T00:00:00.000Z");
  const speed = posts.find((call) => call.body.metric === "vercel.speed_insights.lcp_ms" && call.body.startTime === "2026-10-19T00:00:00.000Z");
  assert.equal("filter" in speed.body, false);
  assert.equal(speed.body.aggregation, "p75");
  assert.equal(posts.some((call) => /^(events|visitor|ip|user)/i.test(JSON.stringify(call.body.groupBy ?? ""))), false);
});

test("the request shape probe walks the candidate granularities and aggregations until one answers", async () => {
  const ctx = context(obsRoute());
  await collectSourceSnapshot(ctx, RANGE, NOW);
  const probes = ctx.calls.filter((call) => call.method === "POST" && call.body.metric === "vercel.function_invocation.count" && call.body.startTime === "2026-11-17T00:00:00.000Z");
  assert.deepEqual(
    probes.map((call) => [call.body.granularity, call.body.aggregation]),
    [
      [{ bucketSeconds: 86400 }, "sum"],
      [{ bucketSeconds: 86400 }, "count"],
      [{ days: 1 }, "sum"],
      [{ days: 1 }, "count"],
    ]
  );
  const other = context(obsRoute({ shape: { granularity: { bucketSeconds: 86400 }, countAggregation: "sum" } }));
  const snapshot = await collectSourceSnapshot(other, RANGE, NOW);
  assert.deepEqual(observabilityShape(other.client), { granularity: GRANULARITY_SHAPES[0], countAggregation: "sum" });
  assert.equal(find(snapshot, "function_invocations").points.find((point) => point.from === "2026-11-17").value, 100);
});

test("a plan without Observability Plus keeps the Speed Insights series and reports the core class", async () => {
  const route = obsRoute({ gate: { core: () => vercelFail(402, `needs plus ${TOKEN}`, { code: "payment_required" }) } });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(snapshot.series.some((item) => item.metric.startsWith("function_")), false);
  assert.ok(find(snapshot, "web_vitals_lcp_p75_ms"));
  assert.ok(snapshot.notes.includes("observability core metrics unavailable: plan does not include (observability core)"));
  assert.ok(!JSON.stringify(snapshot).includes("needs plus"));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
});

test("a plan without any observability access reports both groups unavailable and no series", async () => {
  for (const status of [403, 404, 401]) {
    const gate = { core: () => vercelFail(status, "no"), speed: () => vercelFail(status, "no") };
    const ctx = context(obsRoute({ gate }));
    const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
    assert.equal(snapshot.series.some((item) => item.metric.startsWith("web_vitals") || item.metric.startsWith("function_")), false);
    assert.equal(snapshot.notes.filter((note) => /observability (core|speed) metrics unavailable/.test(note)).length, 2);
    assert.equal(ctx.calls.filter((call) => call.method === "POST").length, 2);
    assert.equal(observabilityShape(ctx.client), null);
  }
});

test("an endpoint that rejects every candidate shape is reported as unrecognized, cleanly", async () => {
  const ctx = context(obsRoute({ shape: { granularity: { never: true } } }));
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.ok(snapshot.notes.includes("observability core metrics unavailable: unrecognized request shape (observability)"));
  assert.equal(snapshot.series.length > 0, true);
  assert.equal(snapshot.series.some((item) => item.metric.startsWith("web_vitals")), false);
  assert.equal(ctx.calls.filter((call) => call.method === "POST").length, 12);
});

test("an answer that cannot be read as daily rows is reported as an unrecognized response", async () => {
  for (const body of [{ result: "x" }, { data: [{ timestamp: "never", value: 1 }] }, "text"]) {
    const route = obsRoute({ overrides: { [QUERY_PATH]: () => json(body) } });
    const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
    assert.ok(snapshot.notes.some((note) => /unrecognized response shape \(observability\)/.test(note)), snapshot.notes.join("|"));
    assert.equal(snapshot.series.some((item) => item.metric.startsWith("web_vitals")), false);
  }
});

test("transient failures stop the probe without guessing other shapes", async () => {
  for (const status of [429, 500]) {
    const ctx = context(obsRoute({ overrides: { [QUERY_PATH]: () => vercelFail(status, "later") } }));
    const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
    assert.ok(snapshot.notes.some((note) => /observability core metrics unavailable: (rate limited|vercel error 500)/.test(note)));
  }
});

test("a metric that fails after detection becomes an unknown series with a class note", async () => {
  let calls = 0;
  const route = obsRoute({
    overrides: {
      [QUERY_PATH]: (call) => {
        calls += 1;
        if (call.body.startTime === "2026-10-19T00:00:00.000Z" && call.body.metric.endsWith("ttfb_ms")) return vercelFail(500, `boom ${TOKEN}`);
        return obsRoute()(call);
      },
    },
  });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assertSnapshotShape(snapshot);
  assert.ok(calls > 0);
  assert.ok(find(snapshot, "web_vitals_ttfb_p75_ms").points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.ok(snapshot.notes.includes("web-app/alpha: web_vitals_ttfb_p75_ms failed: vercel error 500 (observability)"));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
});

test("days older than the 30 day retention or in the future are unknown and cost no query", async () => {
  const ctx = context(obsRoute());
  const old = await collectSourceSnapshot(ctx, { from: "2026-08-01", to: "2026-08-20" }, NOW);
  assert.ok(find(old, "function_invocations").points.every((point) => point.value === null && point.completeness === "unknown"));
  const queries = ctx.calls.filter((call) => call.method === "POST");
  assert.ok(queries.every((call) => call.body.startTime === "2026-11-17T00:00:00.000Z"));
  const future = await collectSourceSnapshot(ctx, { from: "2026-11-25", to: "2026-11-28" }, NOW);
  assert.ok(find(future, "web_vitals_lcp_p75_ms").points.every((point) => point.value === null));
  const mixed = await collectSourceSnapshot(context(obsRoute()), { from: "2026-10-10", to: "2026-10-20" }, NOW);
  assert.equal(find(mixed, "function_invocations").points.find((point) => point.from === "2026-10-18").value, null);
  assert.equal(find(mixed, "function_invocations").points.find((point) => point.from === "2026-10-19").value, 0);
});

test("without a team the owner is the account id, and a missing id makes the feature unavailable", async () => {
  const ctx = context(obsRoute());
  await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(ctx.calls.find((call) => call.method === "POST").body.scope.ownerId, "u1");
  const noId = context(obsRoute({ overrides: { "/v2/user": () => json({ user: { username: "x" } }) } }));
  const snapshot = await collectSourceSnapshot(noId, RANGE, NOW);
  assert.ok(snapshot.notes.some((note) => /observability unavailable: vercel error 200 \(account\)|unrecognized response \(account\)/.test(note)));
  assert.equal(noId.calls.some((call) => call.method === "POST"), false);
  const denied = context(obsRoute({ overrides: { "/v2/user": () => vercelFail(403, "no") } }));
  const second = await collectSourceSnapshot(denied, RANGE, NOW);
  assert.ok(second.notes.includes("observability unavailable: permission denied (account)"));
});

test("projects that could not be resolved produce no observability call", async () => {
  const ctx = makeContext((call) => (call.path.startsWith("/v9/projects/") ? vercelFail(404, "nf", { code: "not_found" }) : obsRoute()(call)), {
    projects: ONE_PROJECT,
    features: new Set(["observability"]),
  });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(ctx.calls.some((call) => call.method === "POST"), false);
  assert.equal(snapshot.series.some((item) => item.metric.startsWith("web_vitals")), false);
});

test("parseObservabilityRows reads the usual envelopes, epoch timestamps and every value key", () => {
  const day = "2026-11-17";
  const ms = Date.parse(`${day}T00:00:00Z`);
  for (const envelope of [(rows) => rows, (rows) => ({ data: rows }), (rows) => ({ rows }), (rows) => ({ results: rows }), (rows) => ({ series: rows })]) {
    assert.equal(parseObservabilityRows(envelope([{ timestamp: `${day}T00:00:00Z`, value: 7 }]), "sum").get(day), 7);
  }
  assert.equal(parseObservabilityRows([{ time: ms, sum: 3 }], "sum").get(day), 3);
  assert.equal(parseObservabilityRows([{ bucket: ms / 1000, count: 4 }], "count").get(day), 4);
  assert.equal(parseObservabilityRows([{ timestamp: ms, p75: 9 }], "p75").get(day), 9);
  assert.equal(parseObservabilityRows([{ timestamp: ms, other: 1 }], "sum").get(day), null);
  assert.equal(parseObservabilityRows({ data: [] }, "sum").size, 0);
  assert.throws(() => parseObservabilityRows({ nothing: true }, "sum"), /unrecognized response shape/);
  assert.throws(() => parseObservabilityRows([{ value: 1 }], "sum"), /unrecognized response shape/);
});

test("buildQueryBody maps the metric specs onto the documented body fields", () => {
  const shape = { granularity: { days: 1 }, countAggregation: "sum" };
  const count = METRICS.find((item) => item.name === "function_invocations");
  const vital = METRICS.find((item) => item.name === "web_vitals_lcp_p75_ms");
  const body = buildQueryBody({ ownerId: "team_x", projectId: "prj_a", spec: count, shape, from: "2026-11-01", to: "2026-11-02" });
  assert.deepEqual(body, {
    metric: "vercel.function_invocation.count",
    scope: { ownerId: "team_x", projectIds: ["prj_a"] },
    aggregation: "sum",
    filter: "environment eq 'production'",
    granularity: { days: 1 },
    startTime: "2026-11-01T00:00:00.000Z",
    endTime: "2026-11-03T00:00:00.000Z",
    bucketTimezone: "UTC",
  });
  assert.equal(buildQueryBody({ ownerId: "o", projectId: "p", spec: vital, shape, from: "2026-11-01", to: "2026-11-01" }).aggregation, "p75");
});

test("resolveOwnerId and probeObservability work directly against the client", async () => {
  const team = makeContext(() => json({}), { teamId: TEAM });
  assert.equal(await resolveOwnerId(team.client, team.config), TEAM);
  assert.equal(team.calls.length, 0);
  const ctx = makeContext(obsRoute());
  const probe = await probeObservability(ctx.client, { ownerId: "u1", projectId: "prj_a", today: "2026-11-18" });
  assert.deepEqual(probe, { core: { available: true, reason: null }, speed: { available: true, reason: null } });
});
