import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregationFor,
  buildQueryBody,
  GRANULARITY_SHAPES,
  METRICS,
  observabilityShape,
  parseObservabilityRows,
  probeObservability,
  QUERY_PATH,
  ACCESS_TTL_MS,
  REJECTION_TTL_MS,
  resolveOwnerId,
} from "../src/observability.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { assertSnapshotShape, healthyRoute, json, makeContext, NOW, TEAM, TOKEN, vercelFail } from "./helpers.js";

const RANGE = { from: "2026-10-10", to: "2026-11-18" };
const ONE_PROJECT = [{ key: "web-app", project: "alpha" }];
const DAILY = { bucketSeconds: 86400 };
const ALL_METRICS = [
  "fast_data_transfer_out",
  "function_errors_5xx",
  "function_invocations",
  "web_vitals_cls_p75",
  "web_vitals_inp_p75_ms",
  "web_vitals_lcp_p75_ms",
  "web_vitals_ttfb_p75_ms",
];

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
    if (day < body.startTime.slice(0, 10) || day >= body.endTime.slice(0, 10)) continue;
    const value = valueFor(body, day);
    if (value !== undefined) rows.push({ timestamp: `${day}T00:00:00.000Z`, [body.aggregation]: value });
  }
  return rows;
}

function acceptedShape(body, { granularity = DAILY, countAggregation = "sum" } = {}) {
  if (JSON.stringify(body.granularity) !== JSON.stringify(granularity)) return false;
  if (/fdt_out_bytes/.test(body.metric)) return body.aggregation === "sum";
  if (/function_invocation\.count/.test(body.metric)) return body.aggregation === countAggregation;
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

function obsSeries(snapshot) {
  return snapshot.series.filter((item) => ALL_METRICS.includes(item.metric));
}

function find(snapshot, metric) {
  return snapshot.series.find((item) => item.metric === metric);
}

function assertAllUnknown(series) {
  assert.ok(series.points.length > 0);
  assert.ok(series.points.every((point) => point.value === null && point.completeness === "unknown"), series.metric);
}

test("snapshot detects the request shape and builds daily series per project", async () => {
  const ctx = context(obsRoute(), { teamId: TEAM });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  const names = snapshot.series
    .filter((item) => item.metric.startsWith("function_") || item.metric.startsWith("fast_") || item.metric.startsWith("web_vitals"))
    .map((item) => item.metric)
    .sort();
  assert.deepEqual(names, ALL_METRICS);
  assert.deepEqual(find(snapshot, "function_invocations").dimensions, { project: "alpha", vercelProject: "web-app" });
  const day = (metric, date) => find(snapshot, metric).points.find((point) => point.from === date);
  assert.deepEqual(day("function_invocations", "2026-11-17"), { from: "2026-11-17", to: "2026-11-17", value: 100, completeness: "complete" });
  assert.deepEqual(day("function_invocations", "2026-11-18"), { from: "2026-11-18", to: "2026-11-18", value: 40, completeness: "partial" });
  assert.deepEqual(day("function_invocations", "2026-11-15"), { from: "2026-11-15", to: "2026-11-15", value: null, completeness: "unknown" });
  assert.equal(day("function_errors_5xx", "2026-11-17").value, 2);
  assert.equal(day("fast_data_transfer_out", "2026-11-17").value, 5000);
  assert.equal(find(snapshot, "fast_data_transfer_out").unit, "bytes");
  assert.equal(day("web_vitals_lcp_p75_ms", "2026-11-17").value, 1800);
  assert.equal(day("web_vitals_cls_p75", "2026-11-17").value, 0.05);
  assert.equal(find(snapshot, "web_vitals_cls_p75").unit, "score");
  assert.deepEqual(day("web_vitals_inp_p75_ms", "2026-11-17"), { from: "2026-11-17", to: "2026-11-17", value: null, completeness: "unknown" });
  assert.deepEqual(day("web_vitals_lcp_p75_ms", "2026-11-15"), { from: "2026-11-15", to: "2026-11-15", value: null, completeness: "unknown" });
  assert.deepEqual(observabilityShape(ctx.client), { granularity: DAILY, countAggregation: "sum" });
  assert.ok(snapshot.notes.some((note) => /observability: production data, UTC days, 30-day retention/.test(note)));
});

test("only the observability query path is ever POSTed and the body carries scope, filter, daily granularity and UTC buckets", async () => {
  const ctx = context(obsRoute(), { teamId: TEAM });
  await collectSourceSnapshot(ctx, RANGE, NOW);
  const posts = ctx.calls.filter((call) => call.method === "POST");
  assert.ok(posts.length > 7);
  assert.ok(posts.every((call) => call.path === QUERY_PATH));
  assert.ok(ctx.calls.filter((call) => call.method !== "POST").every((call) => call.method === "GET"));
  assert.ok(posts.every((call) => call.query.teamId === TEAM));
  assert.ok(posts.every((call) => JSON.stringify(call.body.granularity) === JSON.stringify(DAILY)));
  const errors = posts.find((call) => /httpStatus ge 500/.test(call.body.filter ?? ""));
  assert.equal(errors.body.filter, "environment eq 'production' and httpStatus ge 500");
  assert.deepEqual(errors.body.scope, { ownerId: TEAM, projectIds: ["prj_web-app"] });
  assert.equal(errors.body.bucketTimezone, "UTC");
  assert.equal(errors.body.startTime, "2026-10-19T00:00:00.000Z");
  assert.equal(errors.body.endTime, "2026-11-19T00:00:00.000Z");
  const speed = posts.find((call) => call.body.metric === "vercel.speed_insights.lcp_ms" && call.body.startTime === "2026-10-19T00:00:00.000Z");
  assert.equal("filter" in speed.body, false);
  assert.equal(speed.body.aggregation, "p75");
  const bytes = posts.filter((call) => call.body.metric === "vercel.request.fdt_out_bytes");
  assert.ok(bytes.length > 0 && bytes.every((call) => call.body.aggregation === "sum"));
  assert.equal(posts.some((call) => "groupBy" in call.body), false);
});

test("the request shape probe tries the documented daily granularity with each count aggregation until one answers", async () => {
  assert.deepEqual(GRANULARITY_SHAPES, [DAILY]);
  const ctx = context(obsRoute({ shape: { countAggregation: "count" } }));
  await collectSourceSnapshot(ctx, RANGE, NOW);
  const probes = ctx.calls.filter((call) => call.method === "POST" && call.body.metric === "vercel.function_invocation.count" && call.body.startTime === "2026-11-17T00:00:00.000Z");
  assert.deepEqual(probes.map((call) => [call.body.granularity, call.body.aggregation]), [[DAILY, "sum"], [DAILY, "count"]]);
  const other = context(obsRoute());
  const snapshot = await collectSourceSnapshot(other, RANGE, NOW);
  assert.deepEqual(observabilityShape(other.client), { granularity: DAILY, countAggregation: "sum" });
  assert.equal(find(snapshot, "function_invocations").points.find((point) => point.from === "2026-11-17").value, 100);
  assert.equal(find(snapshot, "fast_data_transfer_out").points.find((point) => point.from === "2026-11-17").value, 5000);
});

test("bytes never fall back to the count aggregation: they are unavailable when only count was accepted", async () => {
  const ctx = context(obsRoute({ shape: { countAggregation: "count" } }));
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.deepEqual(observabilityShape(ctx.client), { granularity: DAILY, countAggregation: "count" });
  assert.equal(find(snapshot, "function_invocations").points.find((point) => point.from === "2026-11-17").value, 100);
  assertAllUnknown(find(snapshot, "fast_data_transfer_out"));
  assert.ok(snapshot.notes.includes("web-app/alpha: fast_data_transfer_out unavailable: sum aggregation not accepted (observability)"));
  const bytesPosts = ctx.calls.filter((call) => call.method === "POST" && call.body.metric === "vercel.request.fdt_out_bytes");
  assert.equal(bytesPosts.length, 0);
});

test("a plan without Observability Plus keeps the Speed Insights series and emits the core series as unknown", async () => {
  const route = obsRoute({ gate: { core: () => vercelFail(402, `needs plus ${TOKEN}`, { code: "payment_required" }) } });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assertSnapshotShape(snapshot);
  for (const metric of ["function_invocations", "function_errors_5xx", "fast_data_transfer_out"]) assertAllUnknown(find(snapshot, metric));
  assert.equal(find(snapshot, "web_vitals_lcp_p75_ms").points.find((point) => point.from === "2026-11-17").value, 1800);
  assert.ok(snapshot.notes.includes("observability core metrics unavailable: plan required (observability core)"));
  assert.ok(!JSON.stringify(snapshot).includes("needs plus"));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
});

test("a plan without any observability access emits every series as unknown and reports both groups", async () => {
  for (const status of [403, 404, 401]) {
    const gate = { core: () => vercelFail(status, "no"), speed: () => vercelFail(status, "no") };
    const ctx = context(obsRoute({ gate }));
    const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
    assertSnapshotShape(snapshot);
    assert.deepEqual(obsSeries(snapshot).map((item) => item.metric).sort(), ALL_METRICS);
    for (const series of obsSeries(snapshot)) assertAllUnknown(series);
    assert.equal(snapshot.notes.filter((note) => /observability (core|speed) metrics unavailable/.test(note)).length, 2);
    assert.equal(ctx.calls.filter((call) => call.method === "POST").length, 2);
    assert.equal(observabilityShape(ctx.client), null);
    assert.equal(snapshot.notes.some((note) => /production data, UTC days/.test(note)), false);
  }
});

test("an endpoint that rejects every candidate shape is reported as unrecognized and its series are unknown", async () => {
  const ctx = context(obsRoute({ shape: { granularity: { never: true } } }));
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.ok(snapshot.notes.includes("observability core metrics unavailable: unrecognized request shape (observability)"));
  for (const series of obsSeries(snapshot)) assertAllUnknown(series);
  assert.equal(obsSeries(snapshot).length, 7);
  assert.equal(ctx.calls.filter((call) => call.method === "POST").length, 3);
});

test("a rejected shape is remembered for six hours so health and snapshots do not resend the probes", async () => {
  const ctx = context(obsRoute({ shape: { granularity: { never: true } } }));
  const posts = () => ctx.calls.filter((call) => call.method === "POST").length;
  await collectSourceHealth(ctx, NOW);
  assert.equal(posts(), 3);
  const health = await collectSourceHealth(ctx, new Date(NOW.getTime() + 3600 * 1000));
  await collectSourceSnapshot(ctx, RANGE, new Date(NOW.getTime() + 2 * 3600 * 1000));
  assert.equal(posts(), 3);
  assert.equal(health.details["capability.observability"], "unavailable: unrecognized request shape (observability)");
  await collectSourceSnapshot(ctx, RANGE, new Date(NOW.getTime() + REJECTION_TTL_MS + 1000));
  assert.equal(posts(), 6);
  const other = context(obsRoute({ shape: { granularity: { never: true } } }));
  await collectSourceSnapshot(other, RANGE, NOW);
  assert.equal(other.calls.filter((call) => call.method === "POST").length, 3);
});

test("access errors are remembered for an hour, transient failures are not", async () => {
  let status = 403;
  const ctx = context(obsRoute({ overrides: { [QUERY_PATH]: () => vercelFail(status, "later") } }));
  const posts = () => ctx.calls.filter((call) => call.method === "POST").length;
  await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(posts(), 2);
  await collectSourceHealth(ctx, new Date(NOW.getTime() + 1800 * 1000));
  await collectSourceSnapshot(ctx, RANGE, new Date(NOW.getTime() + 3000 * 1000));
  assert.equal(posts(), 2);
  await collectSourceSnapshot(ctx, RANGE, new Date(NOW.getTime() + ACCESS_TTL_MS + 1000));
  assert.equal(posts(), 4);
  for (const code of [401, 402, 404]) {
    status = code;
    const other = context(obsRoute({ overrides: { [QUERY_PATH]: () => vercelFail(code, "x") } }));
    await collectSourceSnapshot(other, RANGE, NOW);
    await collectSourceSnapshot(other, RANGE, NOW);
    assert.equal(other.calls.filter((call) => call.method === "POST").length, 2);
  }
  for (const code of [429, 500]) {
    const transient = context(obsRoute({ overrides: { [QUERY_PATH]: () => vercelFail(code, "x") } }));
    await collectSourceSnapshot(transient, RANGE, NOW);
    const first = transient.calls.filter((call) => call.method === "POST").length;
    await collectSourceSnapshot(transient, RANGE, NOW);
    assert.equal(transient.calls.filter((call) => call.method === "POST").length, first * 2);
  }
});

test("once a shape was accepted, health and snapshots do not probe again", async () => {
  const ctx = context(obsRoute());
  const posts = () => ctx.calls.filter((call) => call.method === "POST");
  await collectSourceHealth(ctx, NOW);
  const probes = posts().length;
  assert.equal(probes, 2);
  await collectSourceHealth(ctx, new Date(NOW.getTime() + 60 * 1000));
  assert.equal(posts().length, probes);
  await collectSourceSnapshot(ctx, RANGE, new Date(NOW.getTime() + 120 * 1000));
  const probeBodies = posts().filter((call) => call.body.startTime === "2026-11-17T00:00:00.000Z" && call.body.endTime === "2026-11-18T00:00:00.000Z");
  assert.equal(probeBodies.length, probes);
  const keys = probeBodies.map((call) => JSON.stringify(call.body));
  assert.equal(new Set(keys).size, keys.length);
});

test("an answer that cannot be read as daily rows is reported as an unrecognized response", async () => {
  for (const body of [{ result: "x" }, { data: [{ timestamp: "never", value: 1 }] }, "text"]) {
    const route = obsRoute({ overrides: { [QUERY_PATH]: () => json(body) } });
    const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
    assert.ok(snapshot.notes.some((note) => /unrecognized response shape \(observability (core|speed)\)/.test(note)), snapshot.notes.join("|"));
    for (const series of obsSeries(snapshot)) assertAllUnknown(series);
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
  const route = obsRoute({
    overrides: {
      [QUERY_PATH]: (call) => {
        if (call.body.startTime === "2026-10-19T00:00:00.000Z" && call.body.metric.endsWith("ttfb_ms")) return vercelFail(500, `boom ${TOKEN}`);
        return obsRoute()(call);
      },
    },
  });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assertSnapshotShape(snapshot);
  assertAllUnknown(find(snapshot, "web_vitals_ttfb_p75_ms"));
  assert.ok(snapshot.notes.includes("web-app/alpha: web_vitals_ttfb_p75_ms failed: vercel error 500 (observability)"));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
});

test("all rows of a day are summed for counts and bytes, never the last one", async () => {
  const route = obsRoute({
    overrides: {
      [QUERY_PATH]: (call) => {
        const body = call.body;
        if (call.body.startTime === "2026-11-17T00:00:00.000Z" && call.body.endTime === "2026-11-18T00:00:00.000Z") return obsRoute()(call);
        const hours = ["T00:00:00Z", "T06:00:00Z", "T12:00:00Z"].map((hour, index) => ({ timestamp: `2026-11-17${hour}`, [body.aggregation]: index + 1 }));
        return json({ data: hours });
      },
    },
  });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  const day = (metric) => find(snapshot, metric).points.find((point) => point.from === "2026-11-17");
  assert.deepEqual(day("function_invocations"), { from: "2026-11-17", to: "2026-11-17", value: 6, completeness: "complete" });
  assert.equal(day("fast_data_transfer_out").value, 6);
  assert.equal(day("function_errors_5xx").value, 6);
});

test("p75 vitals returned as sub-daily rows are unknown, never the last row, and noted", async () => {
  const route = obsRoute({
    overrides: {
      [QUERY_PATH]: (call) => {
        if (!call.body.metric.endsWith("lcp_ms") || call.body.startTime !== "2026-10-19T00:00:00.000Z") return obsRoute()(call);
        return json({
          data: [
            { timestamp: "2026-11-16T00:00:00Z", p75: 1500 },
            { timestamp: "2026-11-17T00:00:00Z", p75: 1000 },
            { timestamp: "2026-11-17T12:00:00Z", p75: 9000 },
          ],
        });
      },
    },
  });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  const points = find(snapshot, "web_vitals_lcp_p75_ms").points;
  assert.equal(points.find((point) => point.from === "2026-11-16").value, 1500);
  assert.deepEqual(points.find((point) => point.from === "2026-11-17"), { from: "2026-11-17", to: "2026-11-17", value: null, completeness: "unknown" });
  assert.ok(snapshot.notes.includes("web-app/alpha: web_vitals_lcp_p75_ms returned sub-daily rows for 1 day(s), those days are unknown"));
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
  assert.equal(find(mixed, "function_invocations").points.find((point) => point.from === "2026-10-19").value, null);
});

test("without a team the owner is the account id, and an unusable account makes every series unknown", async () => {
  const ctx = context(obsRoute());
  await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(ctx.calls.find((call) => call.method === "POST").body.scope.ownerId, "u1");
  const noId = context(obsRoute({ overrides: { "/v2/user": () => json({ user: { username: "x" } }) } }));
  const snapshot = await collectSourceSnapshot(noId, RANGE, NOW);
  assert.ok(snapshot.notes.some((note) => /observability unavailable: unrecognized response shape \(account\)/.test(note)));
  assert.equal(noId.calls.some((call) => call.method === "POST"), false);
  assert.deepEqual(obsSeries(snapshot).map((item) => item.metric).sort(), ALL_METRICS);
  for (const series of obsSeries(snapshot)) assertAllUnknown(series);
  const denied = context(obsRoute({ overrides: { "/v2/user": () => vercelFail(403, "no") } }));
  const second = await collectSourceSnapshot(denied, RANGE, NOW);
  assert.ok(second.notes.includes("observability unavailable: permission denied (account)"));
});

test("projects that could not be resolved get unknown observability series and cost no call", async () => {
  const ctx = makeContext((call) => (call.path.startsWith("/v9/projects/") ? vercelFail(404, "nf", { code: "not_found" }) : obsRoute()(call)), {
    projects: ONE_PROJECT,
    features: new Set(["observability"]),
  });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(ctx.calls.some((call) => call.method === "POST"), false);
  assert.deepEqual(obsSeries(snapshot).map((item) => item.metric).sort(), ALL_METRICS);
  for (const series of obsSeries(snapshot)) assertAllUnknown(series);
});

test("a resolved project and an unresolved one both appear, the second only as unknown series", async () => {
  const ctx = makeContext((call) => (call.path === "/v9/projects/prj_bbb222" ? vercelFail(404, "nf", { code: "not_found" }) : obsRoute()(call)), {
    features: new Set(["observability"]),
  });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  const mine = obsSeries(snapshot).filter((item) => item.dimensions.project === "beta");
  assert.equal(mine.length, 7);
  for (const series of mine) assertAllUnknown(series);
  assert.equal(find(snapshot, "function_invocations").points.find((point) => point.from === "2026-11-17").value, 100);
});

test("every query carries an explicit limit covering the window", async () => {
  const ctx = context(obsRoute());
  await collectSourceSnapshot(ctx, RANGE, NOW);
  const real = ctx.calls.filter((call) => call.method === "POST" && call.body.startTime === "2026-10-19T00:00:00.000Z");
  assert.ok(real.length > 0);
  assert.ok(real.every((call) => call.body.limit === 31));
  const probes = ctx.calls.filter((call) => call.method === "POST" && call.body.startTime === "2026-11-17T00:00:00.000Z" && call.body.endTime === "2026-11-18T00:00:00.000Z");
  assert.ok(probes.length > 0 && probes.every((call) => call.body.limit === 1));
});

test("days absent from the response are unknown, never 0, whatever the response size", async () => {
  const snapshot = await collectSourceSnapshot(context(obsRoute()), RANGE, NOW);
  const invocations = find(snapshot, "function_invocations").points;
  assert.equal(invocations.find((point) => point.from === "2026-11-17").value, 100);
  assert.deepEqual(invocations.find((point) => point.from === "2026-11-10"), { from: "2026-11-10", to: "2026-11-10", value: null, completeness: "unknown" });
  assert.ok(invocations.every((point) => point.value !== 0));
  assert.ok(snapshot.notes.some((note) => /days absent from a response are unknown/.test(note)));
  const full = Array.from({ length: 31 }, (_, index) => ({ timestamp: new Date(Date.parse("2026-10-19T00:00:00Z") + index * 86400000).toISOString(), value: 0 }));
  const zeros = obsRoute({ overrides: { [QUERY_PATH]: (call) => (call.body.limit === 1 ? obsRoute()(call) : json({ data: full })) } });
  const explicit = await collectSourceSnapshot(context(zeros), RANGE, NOW);
  assert.ok(find(explicit, "function_invocations").points.filter((point) => point.from >= "2026-10-19").every((point) => point.value === 0));
});

test("observability rows are validated strictly: timestamps, finite non-negative numbers, positive percentiles", async () => {
  const cases = [
    { timestamp: 1e20, value: 1 },
    { timestamp: "17/11/2026", value: 1 },
    { timestamp: true, value: 1 },
    { value: 1 },
    null,
    "row",
    { time: "2026-11-17T00:00:00Z", value: 1 },
  ];
  for (const bad of cases) {
    const route = obsRoute({
      overrides: {
        [QUERY_PATH]: (call) => (call.body.limit === 1 ? obsRoute()(call) : json({ data: [{ timestamp: "2026-11-16T00:00:00Z", value: 3 }, bad] })),
      },
    });
    const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
    assertSnapshotShape(snapshot);
    for (const series of obsSeries(snapshot)) assertAllUnknown(series);
    assert.ok(snapshot.notes.some((note) => /had 1 unreadable rows, the affected days are unknown/.test(note)), JSON.stringify(bad));
  }
});

test("a dated row with an invalid value makes only its day unknown, and overflowing sums are unknown", async () => {
  const bads = [-7, "5", 1e308, 2 ** 60, {}, true];
  for (const bad of bads) {
    const route = obsRoute({
      overrides: {
        [QUERY_PATH]: (call) =>
          call.body.limit === 1
            ? obsRoute()(call)
            : json({ data: [{ timestamp: "2026-11-16T00:00:00Z", value: 3 }, { timestamp: "2026-11-17T00:00:00Z", value: bad }] }),
      },
    });
    const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
    const points = find(snapshot, "function_invocations").points;
    assert.equal(points.find((point) => point.from === "2026-11-16").value, 3);
    assert.deepEqual(points.find((point) => point.from === "2026-11-17"), { from: "2026-11-17", to: "2026-11-17", value: null, completeness: "unknown" });
  }
  const huge = obsRoute({
    overrides: {
      [QUERY_PATH]: (call) =>
        call.body.limit === 1
          ? obsRoute()(call)
          : json({ data: [{ timestamp: "2026-11-17T00:00:00Z", value: Number.MAX_SAFE_INTEGER }, { timestamp: "2026-11-17T06:00:00Z", value: Number.MAX_SAFE_INTEGER }] }),
    },
  });
  const overflow = await collectSourceSnapshot(context(huge), RANGE, NOW);
  assert.equal(find(overflow, "function_invocations").points.find((point) => point.from === "2026-11-17").value, null);
});

test("a zero or negative p75 is unreadable while a zero count is a real value", async () => {
  const route = obsRoute({
    overrides: {
      [QUERY_PATH]: (call) => {
        if (call.body.limit === 1) return obsRoute()(call);
        return json({ data: [{ timestamp: "2026-11-17T00:00:00Z", value: 0 }] });
      },
    },
  });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assert.equal(find(snapshot, "function_invocations").points.find((point) => point.from === "2026-11-17").value, 0);
  assert.equal(find(snapshot, "web_vitals_lcp_p75_ms").points.find((point) => point.from === "2026-11-17").value, null);
});

test("the documented rows key must hold an array: a data object next to an empty series array is a shape error", async () => {
  for (const body of [{ data: { points: [{ timestamp: "2026-11-17", value: 4 }] }, series: [] }, { error: { message: "x" }, rows: [] }, { rows: "x" }, {}, "text", 5, { data: null }]) {
    const route = obsRoute({ overrides: { [QUERY_PATH]: (call) => (call.body.limit === 1 ? obsRoute()(call) : json(body)) } });
    const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
    assert.ok(snapshot.notes.some((note) => /failed: unrecognized response shape \(observability\)/.test(note)), JSON.stringify(body));
    for (const series of obsSeries(snapshot)) assertAllUnknown(series);
  }
});

test("a speed-only success exercises the granularity but never records an unexercised count aggregation", async () => {
  const route = obsRoute({ gate: { core: () => vercelFail(402, "plus") } });
  const ctx = context(route);
  await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.deepEqual(observabilityShape(ctx.client), { granularity: DAILY, countAggregation: null });
  const speedBodies = ctx.calls.filter((call) => call.method === "POST" && call.body.metric.startsWith("vercel.speed_insights") && call.body.limit === 1).map((call) => JSON.stringify(call.body));
  assert.equal(new Set(speedBodies).size, speedBodies.length);
});

test("the p75 probe is sent once per window, never once per count aggregation candidate", async () => {
  const ctx = context(obsRoute({ shape: { granularity: { never: true } } }));
  await collectSourceSnapshot(ctx, RANGE, NOW);
  const probes = ctx.calls.filter((call) => call.method === "POST").map((call) => JSON.stringify(call.body));
  assert.equal(new Set(probes).size, probes.length);
  assert.equal(ctx.calls.filter((call) => call.method === "POST" && call.body.aggregation === "p75").length, 1);
});

test("parseObservabilityRows reads the usual envelopes, epoch timestamps and every value key", () => {
  const day = "2026-11-17";
  const ms = Date.parse(day + "T00:00:00Z");
  const value = (response, aggregation, kind) => parseObservabilityRows(response, aggregation, kind).byDay.get(day);
  for (const envelope of [(rows) => rows, (rows) => ({ data: rows }), (rows) => ({ rows }), (rows) => ({ results: rows }), (rows) => ({ series: rows })]) {
    assert.equal(value(envelope([{ timestamp: day + "T00:00:00Z", value: 7 }]), "sum"), 7);
  }
  assert.equal(value([{ timestamp: ms, sum: 3 }], "sum"), 3);
  assert.equal(value([{ timestamp: ms / 1000, count: 4 }], "count"), 4);
  assert.equal(value([{ timestamp: ms, p75: 9 }], "p75", "p75"), 9);
  assert.equal(value([{ timestamp: ms, other: 1 }], "sum"), null);
  assert.equal(parseObservabilityRows({ data: [] }, "sum").byDay.size, 0);
  assert.throws(() => parseObservabilityRows({ nothing: true }, "sum"), /unrecognized response shape/);
  assert.throws(() => parseObservabilityRows([{ value: 1 }], "sum"), /unrecognized response shape/);
});

test("parseObservabilityRows sums a day for counts and refuses to merge percentiles", () => {
  const rows = [
    { timestamp: "2026-11-17T00:00:00Z", value: 1 },
    { timestamp: "2026-11-17T08:00:00Z", value: 2 },
    { timestamp: "2026-11-18T00:00:00Z", value: 5 },
    { timestamp: "2026-11-19T00:00:00Z", value: 1 },
    { timestamp: "2026-11-19T10:00:00Z" },
  ];
  const counts = parseObservabilityRows(rows, "sum", "count");
  assert.deepEqual([...counts.byDay], [["2026-11-17", 3], ["2026-11-18", 5], ["2026-11-19", null]]);
  assert.equal(counts.subDaily.size, 0);
  const vitals = parseObservabilityRows(rows, "p75", "p75");
  assert.deepEqual([...vitals.byDay], [["2026-11-17", null], ["2026-11-18", 5], ["2026-11-19", null]]);
  assert.deepEqual([...vitals.subDaily], ["2026-11-17"]);
});

test("buildQueryBody maps the metric specs onto the documented body fields", () => {
  const shape = { granularity: DAILY, countAggregation: "count" };
  const count = METRICS.find((item) => item.name === "function_invocations");
  const bytes = METRICS.find((item) => item.name === "fast_data_transfer_out");
  const vital = METRICS.find((item) => item.name === "web_vitals_lcp_p75_ms");
  const body = buildQueryBody({ ownerId: "team_x", projectId: "prj_a", spec: count, shape, from: "2026-11-01", to: "2026-11-02" });
  assert.deepEqual(body, {
    metric: "vercel.function_invocation.count",
    scope: { ownerId: "team_x", projectIds: ["prj_a"] },
    aggregation: "count",
    filter: "environment eq 'production'",
    granularity: DAILY,
    startTime: "2026-11-01T00:00:00.000Z",
    endTime: "2026-11-03T00:00:00.000Z",
    limit: 2,
    bucketTimezone: "UTC",
  });
  assert.equal(aggregationFor(bytes, shape), "sum");
  assert.equal(aggregationFor(vital, shape), "p75");
  assert.equal(aggregationFor(count, { ...shape, countAggregation: "sum" }), "sum");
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
