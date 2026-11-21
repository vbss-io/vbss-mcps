import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { registerTools } from "../src/tools.js";
import {
  allFeatures,
  echoed,
  assertSnapshotShape,
  builtDeployment,
  deploymentsPage,
  healthyRoute,
  json,
  makeContext,
  makeFakeServer,
  NOW,
  TOKEN,
  vercelFail,
} from "./helpers.js";

const EMAIL = "owner@example.test";
const LEAKY = `contact ${EMAIL} or visit https://internal.example.test/secret to get access`;

function leakyRoute(status, { keepProjects = true } = {}) {
  return (call) => {
    if (keepProjects && call.path.startsWith("/v9/projects/") && !call.path.endsWith("/domains")) return healthyRoute(call);
    return vercelFail(status, LEAKY, { code: "forbidden" });
  };
}

function assertNoFreeText(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const forbidden of [EMAIL, "contact", "internal.example.test", "secret", TOKEN]) {
    assert.ok(!text.includes(forbidden), `${label} leaked ${forbidden}`);
  }
}

const TOOL_CALLS = [
  ["list_projects", {}],
  ["list_deployments", { project: "web-app", limit: 5 }],
  ["list_failed_deployments", { project: "web-app", limit: 5 }],
  ["source_health", {}],
  ["source_snapshot", { from: "2026-11-01", to: "2026-11-18" }],
  ["plan_probe", {}],
  ["web_analytics_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" }],
  ["billing_charges_summary", { from: "2026-11-01", to: "2026-11-18" }],
  ["domain_health", { project: "web-app" }],
  ["observability_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" }],
];

test("no Vercel free text reaches health, snapshot or any tool, whatever the status", async () => {
  for (const status of [400, 401, 402, 403, 404, 422, 429, 500, 502]) {
    for (const keepProjects of [true, false]) {
      const route = leakyRoute(status, { keepProjects });
      const health = await collectSourceHealth(makeContext(route, { features: allFeatures() }), NOW);
      assertNoFreeText(health, `health ${status}`);
      const snapshot = await collectSourceSnapshot(makeContext(route, { features: allFeatures(), webAnalyticsWindowMonths: 12 }), { from: "2026-11-01", to: "2026-11-18" }, NOW);
      assertNoFreeText(snapshot, `snapshot ${status}`);
      const ctx = makeContext(route, { features: allFeatures(), webAnalyticsWindowMonths: 12 });
      const server = makeFakeServer();
      registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
      for (const [name, args] of TOOL_CALLS) {
        assertNoFreeText((await server.call(name, args)).content[0].text, `${name} ${status}`);
      }
    }
  }
});

test("a 403 with an email in its message still maps to the right credential state and class", async () => {
  const health = await collectSourceHealth(makeContext(() => vercelFail(403, LEAKY, { invalidToken: true }), { features: allFeatures() }), NOW);
  assert.equal(health.credential.state, "expired");
  assert.ok(health.problems.some((problem) => /token verification failed: HTTP 403: permission denied/.test(problem)));
  assertNoFreeText(health, "expired health");
  const ctx = makeContext((call) => (call.path.startsWith("/v9/projects/") ? healthyRoute(call) : vercelFail(403, LEAKY)), { features: allFeatures() });
  const named = await collectSourceHealth(ctx, NOW);
  assert.equal(named.credential.state, "unknown");
});

const OCT_EVENTS = Array.from({ length: 20 }, (_, index) => ({ eventName: `x${index}`, count: index + 1, visitors: 1 }));
const NOV_EVENTS = [
  { eventName: "late", count: 100, visitors: 1 },
  { eventName: "x19", count: 1, visitors: 1 },
];

function eventRoute(call) {
  if (call.path === "/v1/query/web-analytics/events/aggregate") return echoed(call, call.query.since.startsWith("2026-10") ? OCT_EVENTS : NOV_EVENTS);
  if (call.path === "/v1/query/web-analytics/visits/aggregate") return echoed(call, []);
  if (call.path === "/v7/deployments") return deploymentsPage([]);
  return healthyRoute(call);
}

test("custom events absent from a window that hit the 20 row limit are unknown, and 0 only when fewer rows came back", async () => {
  const ctx = makeContext(eventRoute, {
    projects: [{ key: "web-app", project: "alpha" }],
    features: new Set(["web-analytics"]),
    webAnalyticsWindowMonths: 12,
  });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const events = (name) => snapshot.series.find((item) => item.metric === "custom_events" && item.dimensions.eventName === name);
  assert.deepEqual(events("late").points.map((point) => [point.value, point.completeness]), [[null, "unknown"], [100, "partial"]]);
  assert.deepEqual(events("x5").points.map((point) => [point.value, point.completeness]), [[6, "complete"], [0, "partial"]]);
  assert.deepEqual(events("x19").points.map((point) => point.value), [20, 1]);
  assert.equal(events("x0"), undefined);
  assert.equal(snapshot.series.filter((item) => item.metric === "custom_events").length, 20);
});

test("future months are unknown for every deployment series, old and new", async () => {
  const route = (call) =>
    call.path === "/v7/deployments"
      ? deploymentsPage([
          builtDeployment("2026-11-17T10:00:00Z", { seconds: 30 }),
          builtDeployment("2026-10-17T10:00:00Z", { state: "ERROR", errorCode: "BUILD_FAILED" }),
        ])
      : healthyRoute(call);
  const snapshot = await collectSourceSnapshot(makeContext(route, { projects: [{ key: "web-app", project: "alpha" }] }), { from: "2026-10-01", to: "2027-01-20" }, NOW);
  assertSnapshotShape(snapshot);
  const metrics = new Set(snapshot.series.map((item) => item.metric));
  for (const metric of ["deployments", "failed_deployments", "production_deployments", "oom_deployments", "build_duration_avg_s", "build_duration_p95_s", "failed_by_error_code"]) {
    assert.ok(metrics.has(metric), metric);
  }
  for (const series of snapshot.series) {
    const labels = series.points.map((point) => point.from);
    assert.deepEqual(labels, ["2026-10-01", "2026-11-01", "2026-12-01", "2027-01-01"]);
    for (const point of series.points.filter((item) => item.from >= "2026-12-01")) {
      assert.equal(point.value, null, `${series.metric} ${point.from}`);
      assert.equal(point.completeness, "unknown");
    }
  }
  const deployments = snapshot.series.find((item) => item.metric === "deployments");
  assert.deepEqual(deployments.points.slice(0, 2).map((point) => [point.value, point.completeness]), [[1, "complete"], [1, "partial"]]);
});

test("web_analytics_summary reads the plan with one call and never runs the capability probes", async () => {
  const route = (call) => {
    if (call.path === "/v2/user") return json({ user: { id: "u1", billing: { plan: "pro" } } });
    if (call.path.startsWith("/v1/query/web-analytics/")) return echoed(call, []);
    return healthyRoute(call);
  };
  const ctx = makeContext(route, { features: allFeatures(), webAnalyticsWindowMonths: null });
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
  const result = await server.call("web_analytics_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" });
  assert.equal(JSON.parse(result.content[0].text).window.months, 12);
  assert.equal(ctx.calls.filter((call) => call.path === "/v2/user").length, 1);
  const probed = ctx.calls.filter((call) =>
    ["/v1/billing/charges", "/v8/certs", "/v2/observability/query", "/v1/query/web-analytics/visits/count", "/v7/deployments"].includes(call.path)
  );
  assert.deepEqual(probed, []);
  assert.ok(ctx.calls.every((call) => call.path === "/v2/user" || call.path.startsWith("/v9/projects/") || call.path.startsWith("/v1/query/web-analytics/")));
});
