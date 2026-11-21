import { test } from "node:test";
import assert from "node:assert/strict";
import { CHARGES_PATH, chargesWindow, probeBilling, summarizeCharges } from "../src/billing.js";
import { collectSourceSnapshot } from "../src/source.js";
import { assertSnapshotShape, healthyRoute, jsonl, makeContext, NOW, TEAM, TOKEN, vercelFail } from "./helpers.js";

const RANGE = { from: "2026-10-01", to: "2026-11-18" };

const ROWS = [
  { ChargePeriodStart: "2026-10-05T00:00:00Z", BilledCost: 1.5, EffectiveCost: 1.25, ServiceName: "Fast Data Transfer", SkuId: "sku_fdt", Tags: { ProjectId: "prj_web-app", ProjectName: "web-app" } },
  { ChargePeriodStart: "2026-10-20T00:00:00Z", BilledCost: 2, EffectiveCost: 2, ServiceName: "Functions", SkuId: "sku_fn", Tags: { ProjectId: "prj_web-app" } },
  { ChargePeriodStart: "2026-11-03T00:00:00Z", BilledCost: 4, EffectiveCost: 3, ServiceName: "Functions", SkuId: "sku_fn", Tags: { ProjectName: "prj_bbb222" } },
  { ChargePeriodStart: "2026-11-04T00:00:00Z", BilledCost: 20, EffectiveCost: 10, ServiceName: "Pro Plan", SkuId: "sku_pro", Tags: {} },
  { ChargePeriodStart: "2026-11-04T00:00:00Z", BilledCost: 7, EffectiveCost: 7, ServiceName: "Functions", SkuId: "sku_fn", Tags: { ProjectId: "prj_other" } },
  { ChargePeriodStart: "2026-11-05T00:00:00Z", BilledCost: "x", EffectiveCost: 1, ServiceName: "Broken", Tags: { ProjectId: "prj_web-app" } },
  { ChargePeriodStart: "2025-01-05T00:00:00Z", BilledCost: 99, EffectiveCost: 99, ServiceName: "Old", Tags: { ProjectId: "prj_web-app" } },
  "not json at all",
];

function context(route, extra = {}) {
  return makeContext(route, { features: new Set(["billing"]), ...extra });
}

function billingRoute(rows = ROWS, overrides = {}) {
  return (call) => {
    if (overrides[call.path]) return overrides[call.path](call);
    if (call.path === CHARGES_PATH) return jsonl(rows);
    if (call.path === "/v7/deployments") return new Response(JSON.stringify({ deployments: [], pagination: { next: null } }), { status: 200 });
    return healthyRoute(call);
  };
}

function assertUnknownCosts(snapshot) {
  const costs = snapshot.series.filter((item) => item.metric.startsWith("cost_"));
  assert.deepEqual(costs.map((item) => item.metric).sort(), ["cost_billed", "cost_billed", "cost_effective", "cost_effective"]);
  assert.ok(costs.every((item) => item.points.every((point) => point.value === null && point.completeness === "unknown")));
}

function find(snapshot, metric, project, extra = {}) {
  return snapshot.series.find(
    (item) => item.metric === metric && item.dimensions.project === project && Object.entries(extra).every(([k, v]) => item.dimensions[k] === v)
  );
}

test("chargesWindow makes the end exclusive, never in the future and at most 365 days", () => {
  assert.deepEqual(chargesWindow({ from: "2026-10-01", to: "2026-10-31" }, "2026-11-18"), { from: "2026-10-01", toExclusive: "2026-11-01", lastDay: "2026-10-31" });
  assert.deepEqual(chargesWindow({ from: "2026-10-01", to: "2027-01-31" }, "2026-11-18"), { from: "2026-10-01", toExclusive: "2026-11-19", lastDay: "2026-11-18" });
  assert.equal(chargesWindow({ from: "2025-01-01", to: "2026-11-18" }, "2026-11-18").from, "2025-11-19");
});

test("snapshot builds cost per project and month with service and SKU dimensions", async () => {
  const ctx = context(billingRoute());
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  const call = ctx.calls.find((item) => item.path === CHARGES_PATH);
  assert.equal(call.method, "GET");
  assert.equal(call.query.from, "2026-10-01T00:00:00.000Z");
  assert.equal(call.query.to, "2026-11-19T00:00:00.000Z");
  assert.deepEqual(find(snapshot, "cost_billed", "alpha").points, [
    { from: "2026-10-01", to: "2026-10-31", value: 3.5, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 0, completeness: "partial" },
  ]);
  assert.equal(find(snapshot, "cost_billed", "alpha").unit, "USD");
  assert.deepEqual(find(snapshot, "cost_effective", "alpha").points.map((point) => point.value), [3.25, 0]);
  assert.deepEqual(find(snapshot, "cost_billed", "beta").points.map((point) => point.value), [0, 4]);
  assert.deepEqual(find(snapshot, "cost_effective_by_service", "alpha", { service: "Functions" }).points.map((point) => point.value), [2, 0]);
  assert.deepEqual(find(snapshot, "cost_effective_by_service", "alpha", { service: "Fast_Data_Transfer" }).points.map((point) => point.value), [1.25, 0]);
  assert.deepEqual(find(snapshot, "cost_effective_by_sku", "beta", { sku: "sku_fn" }).points.map((point) => point.value), [0, 3]);
  assert.equal(find(snapshot, "cost_effective_by_service", "alpha", { service: "Pro_Plan" }), undefined);
  assert.equal(find(snapshot, "cost_effective_by_service", "alpha", { service: "Old" }), undefined);
  assert.ok(snapshot.notes.some((note) => /1 charge rows without a project tag \(USD 10\) are team-level/.test(note)));
  assert.ok(snapshot.notes.some((note) => /2 charge rows without a valid date or cost were ignored/.test(note)));
});

test("charges are requested for the team and cost dimensions keep only the top services", async () => {
  const many = Array.from({ length: 12 }, (_, index) => ({
    ChargePeriodStart: "2026-10-05T00:00:00Z",
    BilledCost: index + 1,
    EffectiveCost: index + 1,
    ServiceName: `Service ${index}`,
    SkuId: `sku_${index}`,
    Tags: { ProjectId: "prj_web-app" },
  }));
  const ctx = context(billingRoute(many), { teamId: TEAM, projects: [{ key: "web-app", project: "alpha" }] });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(ctx.calls.find((item) => item.path === CHARGES_PATH).query.teamId, TEAM);
  const services = snapshot.series.filter((item) => item.metric === "cost_effective_by_service").map((item) => item.dimensions.service);
  assert.equal(services.length, 8);
  assert.ok(services.includes("Service_11") && !services.includes("Service_0"));
});

test("a range longer than a year clamps the request and marks the earlier months unknown", async () => {
  const ctx = context(billingRoute(), { projects: [{ key: "web-app", project: "alpha" }] });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2025-10-20", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const call = ctx.calls.find((item) => item.path === CHARGES_PATH);
  assert.equal(call.query.from, "2025-11-19T00:00:00.000Z");
  const points = find(snapshot, "cost_billed", "alpha").points;
  assert.deepEqual(points[0], { from: "2025-10-20", to: "2025-10-31", value: null, completeness: "unknown" });
  assert.equal(points[1].completeness, "partial");
  assert.ok(snapshot.notes.some((note) => /limited to 365 days/.test(note)));
});

test("a range before today does not ask for future charges and later months are unknown", async () => {
  const ctx = context(billingRoute(), { projects: [{ key: "web-app", project: "alpha" }] });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-12-10" }, NOW);
  assert.equal(ctx.calls.find((item) => item.path === CHARGES_PATH).query.to, "2026-11-19T00:00:00.000Z");
  const points = find(snapshot, "cost_billed", "alpha").points;
  assert.deepEqual(points.map((point) => point.completeness), ["complete", "partial", "unknown"]);
});

test("billing that the plan or role does not allow adds a class note and unknown cost series", async () => {
  for (const [status, expected] of [
    [403, /billing unavailable: permission denied \(billing\)/],
    [402, /plan required \(billing\)/],
    [404, /not found \(billing\)/],
  ]) {
    const ctx = context(billingRoute(ROWS, { [CHARGES_PATH]: () => vercelFail(status, `hobby has no billing ${TOKEN}`) }));
    const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
    assertUnknownCosts(snapshot);
    assert.ok(snapshot.notes.some((note) => expected.test(note)));
    assert.ok(!JSON.stringify(snapshot).includes("hobby has no billing"));
    assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
  }
});

test("an empty charge stream is reported with unknown costs instead of zeros", async () => {
  const snapshot = await collectSourceSnapshot(context(billingRoute([])), RANGE, NOW);
  assertUnknownCosts(snapshot);
  assert.ok(snapshot.notes.some((note) => /no charge rows returned/.test(note)));
});

test("a stream over the row cap is flagged and its rows are ignored when invalid", async () => {
  const flood = new Response("{}\n".repeat(200001), { status: 200 });
  const ctx = context((call) => (call.path === CHARGES_PATH ? flood : billingRoute()(call)), { projects: [{ key: "web-app", project: "alpha" }] });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.ok(snapshot.notes.some((note) => /truncated at the row cap/.test(note)));
  assert.ok(find(snapshot, "cost_billed", "alpha").points.every((point) => point.completeness === "partial"));
  assert.ok(find(snapshot, "cost_effective", "alpha").points.every((point) => point.completeness === "partial"));
  assert.ok(snapshot.notes.some((note) => /200000 charge rows without a valid date or cost were ignored/.test(note)));
});

test("projects that could not be resolved produce no billing series and no call", async () => {
  const ctx = context((call) => (call.path.startsWith("/v9/projects/") ? vercelFail(404, "nf", { code: "not_found" }) : billingRoute()(call)));
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(snapshot.series.some((item) => item.metric.startsWith("cost_")), false);
  assert.equal(ctx.calls.some((item) => item.path === CHARGES_PATH), false);
});

test("probeBilling checks one recent day and classifies failures", async () => {
  const ok = makeContext(() => jsonl([]));
  assert.deepEqual(await probeBilling(ok.client, "2026-11-18"), { available: true, reason: null, rows: 0 });
  assert.equal(ok.calls[0].query.from, "2026-11-17T00:00:00.000Z");
  assert.equal(ok.calls[0].query.to, "2026-11-19T00:00:00.000Z");
  const denied = makeContext(() => vercelFail(403, "no"));
  assert.deepEqual(await probeBilling(denied.client, "2026-11-18"), { available: false, reason: "permission denied (billing)", rows: 0 });
});

test("billing_charges_summary data has no rows and aggregates only", async () => {
  const resolved = [
    { entry: { key: "web-app", project: "alpha" }, id: "prj_web-app", name: "web-app" },
    { entry: { key: "prj_bbb222", project: "beta" }, id: "prj_bbb222", name: "prj_bbb222" },
  ];
  const { client } = makeContext(billingRoute());
  const summary = await summarizeCharges({ client, resolved, range: RANGE, today: "2026-11-18" });
  assert.equal(summary.from, "2026-10-01");
  assert.equal(summary.to, "2026-11-18");
  assert.equal(summary.unattributedRows, 1);
  assert.equal(summary.unattributedUsd, 10);
  assert.equal(summary.invalidRows, 2);
  assert.deepEqual(summary.projects[0].months, [{ month: "2026-10", billedUsd: 3.5, effectiveUsd: 3.25 }]);
  assert.deepEqual(summary.projects[0].topServices, ["Functions", "Fast_Data_Transfer"]);
  assert.deepEqual(summary.projects[1].topSkus, ["sku_fn"]);
  assert.ok(!JSON.stringify(summary).includes("Pro_Plan"));
});
