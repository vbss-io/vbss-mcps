import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceSnapshot } from "../src/source.js";
import { assertSnapshotShape, builtDeployment, deploymentsPage, healthyRoute, makeContext, NOW } from "./helpers.js";

function route(call) {
  if (call.path !== "/v7/deployments") return healthyRoute(call);
  if (call.query.projectId !== "prj_web-app") return deploymentsPage([]);
  return deploymentsPage([
    builtDeployment("2026-11-17T10:00:00Z", { seconds: 30 }),
    builtDeployment("2026-10-20T10:00:00Z", { seconds: 60 }),
    builtDeployment("2026-10-15T10:00:00Z", { seconds: 120, target: "preview" }),
    builtDeployment("2026-10-10T10:00:00Z", { state: "ERROR", errorCode: "BUILD_FAILED", oom: true }),
    builtDeployment("2026-10-09T10:00:00Z", { state: "ERROR", target: "preview", errorCode: "BUILD_FAILED" }),
    builtDeployment("2026-10-08T10:00:00Z", { state: "ERROR", errorCode: "bad code!" }),
    builtDeployment("2026-10-07T10:00:00Z", { state: "CANCELED", seconds: 4000 }),
  ]);
}

function find(snapshot, metric, project, errorCode) {
  return snapshot.series.find(
    (item) => item.metric === metric && item.dimensions.project === project && item.dimensions.errorCode === errorCode
  );
}

test("snapshot adds build duration, production, oom and error code series next to the existing ones", async () => {
  const snapshot = await collectSourceSnapshot(makeContext(route), { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const values = (metric, code) => find(snapshot, metric, "alpha", code).points.map((point) => point.value);
  assert.deepEqual(values("deployments"), [6, 1]);
  assert.deepEqual(values("failed_deployments"), [3, 0]);
  assert.deepEqual(values("production_deployments"), [4, 1]);
  assert.deepEqual(values("oom_deployments"), [1, 0]);
  assert.deepEqual(values("build_duration_avg_s"), [90, 30]);
  assert.deepEqual(values("build_duration_p95_s"), [120, 30]);
  assert.deepEqual(values("failed_by_error_code", "BUILD_FAILED"), [2, 0]);
  assert.equal(find(snapshot, "failed_by_error_code", "alpha", "bad code!"), undefined);
  assert.equal(find(snapshot, "build_duration_avg_s", "alpha").unit, "seconds");
  assert.equal(find(snapshot, "failed_by_error_code", "alpha", "BUILD_FAILED").unit, "deployments");
  assert.deepEqual(find(snapshot, "failed_by_error_code", "alpha", "BUILD_FAILED").dimensions, {
    project: "alpha",
    vercelProject: "web-app",
    errorCode: "BUILD_FAILED",
  });
});

test("a month without finished builds has an unknown duration, never zero", async () => {
  const snapshot = await collectSourceSnapshot(makeContext(route), { from: "2026-10-01", to: "2026-11-18" }, NOW);
  for (const metric of ["build_duration_avg_s", "build_duration_p95_s"]) {
    for (const point of find(snapshot, metric, "beta").points) {
      assert.equal(point.value, null);
      assert.equal(point.completeness, "unknown");
    }
  }
  assert.deepEqual(find(snapshot, "deployments", "beta").points.map((point) => point.value), [0, 0]);
  assert.equal(find(snapshot, "failed_by_error_code", "beta", "BUILD_FAILED"), undefined);
});

test("a failing listing makes every deploy health series unknown and adds no error code series", async () => {
  const ctx = makeContext((call) => (call.path === "/v7/deployments" ? new Response("{}", { status: 500 }) : healthyRoute(call)));
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(snapshot.series.length, 12);
  assert.ok(snapshot.series.every((item) => item.points.every((point) => point.value === null && point.completeness === "unknown")));
  assert.equal(snapshot.notes.filter((note) => /deployments query failed/.test(note)).length, 2);
});

test("snapshots keep working when only the v6 listing answers", async () => {
  const ctx = makeContext((call) => {
    if (call.path === "/v7/deployments") return new Response(JSON.stringify({ error: { code: "not_found", message: "x" } }), { status: 404 });
    if (call.path === "/v6/deployments") return route({ ...call, path: "/v7/deployments" });
    return healthyRoute(call);
  });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assert.deepEqual(find(snapshot, "deployments", "alpha").points.map((point) => point.value), [6, 1]);
  assert.ok(ctx.calls.some((call) => call.path === "/v6/deployments"));
});
