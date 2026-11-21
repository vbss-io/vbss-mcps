import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot, finalizeSeries } from "../src/source.js";
import { registerTools } from "../src/tools.js";
import {
  allFeatures,
  assertHealthShape,
  assertSnapshotShape,
  deployment,
  deploymentsPage,
  echoed,
  healthyRoute,
  json,
  jsonl,
  makeContext,
  makeFakeServer,
  NOW,
  parseText,
  PROJECTS,
  vercelFail,
} from "./helpers.js";

const P1 = [{ key: "web-app", project: "alpha" }];
const DAY = 86400000;
const DEPLOY = ["deployments", "failed_deployments", "production_deployments", "oom_deployments", "build_duration_avg_s", "build_duration_p95_s"];

function good(call) {
  if (call.path === "/v1/query/web-analytics/visits/count") return json({ data: { pageviews: 1, visitors: 1 } });
  if (call.path === "/v1/query/web-analytics/visits/aggregate") {
    return echoed(call, call.query.by === "month" ? [{ timestamp: "2026-11-01T00:00:00Z", pageviews: 30, visitors: 9 }] : [{ timestamp: "2026-11-17T00:00:00Z", pageviews: 3, visitors: 2 }]);
  }
  if (call.path === "/v1/query/web-analytics/events/aggregate") return echoed(call, [{ eventName: "signup", count: 2 }]);
  if (call.path === "/v1/billing/charges") {
    return jsonl([{ ChargePeriodStart: "2026-11-03T00:00:00Z", BilledCost: 2, EffectiveCost: 2, ServiceName: "Functions", SkuId: "fn", Tags: { ProjectName: "web-app" } }]);
  }
  if (call.path.startsWith("/v9/projects/") && call.path.endsWith("/domains")) return json({ domains: [{ name: "good.example.com", apexName: "example.com", verified: true }] });
  if (call.path.startsWith("/v6/domains/")) return json({ misconfigured: false, configuredBy: "A" });
  if (call.path.startsWith("/v5/domains/")) return json({ domain: { expiresAt: NOW.getTime() + 40 * DAY } });
  if (call.path === "/v8/certs") return json({ certs: [{ cns: ["good.example.com"], expiresAt: NOW.getTime() + 50 * DAY }] });
  if (call.path === "/v2/observability/query") return json({ data: [{ timestamp: "2026-11-17T00:00:00Z", value: 4 }] });
  return healthyRoute(call);
}

async function snapshot(over, { features = new Set(), from = "2026-09-01", to = "2026-11-18", projects = P1 } = {}) {
  const ctx = makeContext((call) => over(call) ?? good(call), { features, projects, webAnalyticsWindowMonths: 12 });
  const result = await collectSourceSnapshot(ctx, { from, to }, NOW);
  assertSnapshotShape(result);
  return { snap: result, ctx };
}

function metric(snap, name, extra = {}) {
  return snap.series.find((item) => item.metric === name && Object.entries(extra).every(([key, value]) => item.dimensions[key] === value));
}

function allUnknown(series) {
  return series.points.length > 0 && series.points.every((point) => point.value === null && point.completeness === "unknown");
}

const isDeployments = (call) => call.path === "/v7/deployments";

test("a deployments page without a deployments array makes every deploy series unknown with a shape note, never 0", async () => {
  for (const body of [{}, { deployments: null }, { deployments: "abc" }, { deployments: { a: 1 } }, { items: [deployment("2026-10-10T00:00:00Z")] }, [], { deployments: [], pagination: { next: "IGNORE bob@example.com" } }]) {
    const { snap } = await snapshot((call) => (isDeployments(call) ? json(body) : undefined));
    for (const name of DEPLOY) assert.ok(allUnknown(metric(snap, name)), `${name} ${JSON.stringify(body)}`);
    assert.ok(snap.notes.includes("web-app/alpha: deployments query failed: unrecognized response shape (deployments)"), JSON.stringify(body));
    assert.ok(!JSON.stringify(snap).includes("bob@example.com"));
  }
});

test("deployment rows with an unreadable creation time make every month unknown, with a count note", async () => {
  const bad = [
    { uid: "dpl_x", created: 1e20, state: "READY" },
    { uid: "dpl_x", created: "1760054400000", state: "READY" },
    { uid: "dpl_x", created: -5, state: "READY" },
    { uid: "dpl_x", state: "READY" },
    null,
    "row",
    [],
  ];
  for (const row of bad) {
    const { snap } = await snapshot((call) => (isDeployments(call) ? deploymentsPage([row, deployment("2026-10-10T00:00:00Z")]) : undefined));
    for (const name of DEPLOY) assert.ok(allUnknown(metric(snap, name)), name);
    assert.ok(snap.notes.includes("web-app/alpha: 1 deployments without a readable creation time, every month is unknown"), JSON.stringify(row));
  }
});

test("a deployment with an unknown state or target keeps the month count as partial and makes failed and production unknown", async () => {
  const rows = [
    { uid: "dpl_1", created: Date.parse("2026-10-10T00:00:00Z") },
    { uid: "dpl_2", created: Date.parse("2026-10-11T00:00:00Z"), state: 42, target: {} },
    deployment("2026-10-12T00:00:00Z", "ERROR", "production", { errorCode: "BUILD_FAILED" }),
    deployment("2026-09-12T00:00:00Z", "READY", "production"),
  ];
  const { snap } = await snapshot((call) => (isDeployments(call) ? deploymentsPage(rows) : undefined));
  const oct = (name) => metric(snap, name).points.find((point) => point.from === "2026-10-01");
  const sep = (name) => metric(snap, name).points.find((point) => point.from === "2026-09-01");
  assert.deepEqual(oct("deployments"), { from: "2026-10-01", to: "2026-10-31", value: 3, completeness: "partial" });
  for (const name of ["failed_deployments", "production_deployments", "build_duration_avg_s", "build_duration_p95_s"]) {
    assert.deepEqual(oct(name), { from: "2026-10-01", to: "2026-10-31", value: null, completeness: "unknown" }, name);
  }
  assert.equal(snap.series.some((item) => item.metric === "failed_by_error_code" && item.points.find((point) => point.from === "2026-10-01").value !== null), false);
  assert.deepEqual(sep("deployments"), { from: "2026-09-01", to: "2026-09-30", value: 1, completeness: "complete" });
  assert.equal(sep("failed_deployments").value, 0);
  assert.equal(sep("production_deployments").value, 1);
  assert.ok(snap.notes.some((note) => /2 deployments with an unrecognized state, failed counts/.test(note)));
  assert.ok(snap.notes.some((note) => /1 deployments with an unrecognized target, production counts/.test(note)));
});

test("a missing or null target is a preview deployment, an out-of-enum target is unknown, and an unknown state alone leaves production intact", async () => {
  const preview = [deployment("2026-10-10T00:00:00Z", "ERROR", "production"), { ...deployment("2026-10-11T00:00:00Z", "READY"), target: undefined }, deployment("2026-10-12T00:00:00Z", "READY", null)];
  const known = await snapshot((call) => (isDeployments(call) ? deploymentsPage(preview) : undefined));
  const octK = (name) => metric(known.snap, name).points.find((point) => point.from === "2026-10-01");
  assert.equal(octK("production_deployments").value, 1);
  assert.equal(octK("deployments").value, 3);
  assert.equal(octK("deployments").completeness, "complete");
  assert.equal(known.snap.notes.some((note) => /unrecognized target/.test(note)), false);
  const targetOnly = [deployment("2026-10-10T00:00:00Z", "ERROR", "production"), { ...deployment("2026-10-11T00:00:00Z", "READY"), target: "mars" }];
  const a = await snapshot((call) => (isDeployments(call) ? deploymentsPage(targetOnly) : undefined));
  const octA = (name) => metric(a.snap, name).points.find((point) => point.from === "2026-10-01");
  assert.equal(octA("failed_deployments").value, 1);
  assert.equal(octA("production_deployments").value, null);
  assert.equal(octA("deployments").completeness, "partial");
  const stateOnly = [deployment("2026-10-10T00:00:00Z", "READY", "production"), { ...deployment("2026-10-11T00:00:00Z", "READY", "production"), state: "TELEPORTED" }];
  const b = await snapshot((call) => (isDeployments(call) ? deploymentsPage(stateOnly) : undefined));
  const octB = (name) => metric(b.snap, name).points.find((point) => point.from === "2026-10-01");
  assert.equal(octB("production_deployments").value, 2);
  assert.equal(octB("failed_deployments").value, null);
});

test("non-finite or out-of-range build timestamps make the build durations unknown without hiding the counts", async () => {
  const rows = [deployment("2026-10-10T00:00:00Z", "READY", "production", { buildingAt: -1e308, ready: 1e308 })];
  const { snap } = await snapshot((call) => (isDeployments(call) ? deploymentsPage(rows) : undefined));
  const oct = (name) => metric(snap, name).points.find((point) => point.from === "2026-10-01");
  assert.equal(oct("deployments").value, 1);
  assert.equal(oct("build_duration_avg_s").value, null);
  assert.equal(oct("build_duration_p95_s").value, null);
  assert.ok(snap.notes.includes("web-app/alpha: 1 deployments with unreadable build timestamps, build durations are unknown for their months"));
});

test("failing or malformed deployments and project bodies end as unknown series with class notes only", async () => {
  const cases = [
    [(call) => (isDeployments(call) ? vercelFail(500, "IGNORE PREVIOUS bob@example.com") : undefined), /vercel error 500/],
    [(call) => (isDeployments(call) ? new Response("IGNORE PREVIOUS bob@example.com", { status: 200 }) : undefined), /response was not valid JSON/],
    [(call) => (call.path.startsWith("/v9/projects/") ? json([1, 2]) : undefined), /unrecognized response shape \(project\)/],
  ];
  for (const [over, note] of cases) {
    const { snap } = await snapshot(over);
    assert.ok(allUnknown(metric(snap, "deployments")));
    assert.ok(snap.notes.some((item) => note.test(item)), snap.notes.join("|"));
    assert.ok(!JSON.stringify(snap).includes("bob@example.com"));
  }
});

test("a thrown JavaScript error never reaches notes, details, problems or tool output", async () => {
  const leaky = new TypeError("Cannot read properties of null (reading 'secretField') at /srv/app.js:12");
  const client = {
    secrets: [],
    get: async () => {
      throw leaky;
    },
    post: async () => {
      throw leaky;
    },
  };
  const config = { token: "tok", teamId: null, projects: P1, features: allFeatures(), webAnalyticsWindowMonths: 12 };
  const snap = await collectSourceSnapshot({ client, config }, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  const health = await collectSourceHealth({ client, config }, NOW);
  const server = makeFakeServer();
  registerTools(server, { client, config, now: () => NOW });
  const outputs = [snap, health];
  for (const [name, args] of [
    ["list_projects", {}],
    ["list_deployments", { project: "web-app", limit: 3 }],
    ["list_failed_deployments", { project: "web-app", limit: 3 }],
    ["plan_probe", {}],
    ["web_analytics_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" }],
    ["billing_charges_summary", { from: "2026-11-01", to: "2026-11-18" }],
    ["domain_health", { project: "web-app" }],
    ["observability_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" }],
    ["source_snapshot", { from: "2026-11-01", to: "2026-11-18" }],
  ]) {
    outputs.push((await server.call(name, args)).content[0].text);
  }
  for (const output of outputs) {
    const text = typeof output === "string" ? output : JSON.stringify(output);
    for (const forbidden of ["Cannot read", "secretField", "srv/app", "TypeError"]) assert.ok(!text.includes(forbidden), forbidden);
  }
  assert.ok(snap.notes.some((note) => /unexpected response/.test(note)));
  assert.ok(health.problems.some((problem) => /unexpected response/.test(problem)));
  assertHealthShape(health);
});

test("tool input errors keep their own message while unexpected failures are generic", async () => {
  const ctx = makeContext(good, { features: allFeatures() });
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
  const bad = await server.call("source_snapshot", { from: "nope", to: "2026-11-18" });
  assert.match(bad.content[0].text, /Invalid from: "nope"/);
  const unknownProject = await server.call("domain_health", { project: "ghost" });
  assert.match(unknownProject.content[0].text, /Project "ghost" is not configured/);
});

test("web analytics rows without a usable date or number, outside the range, or with a non-array body never become zero", async () => {
  const AGG = "/v1/query/web-analytics/visits/aggregate";
  const features = new Set(["web-analytics"]);
  const outside = await snapshot((call) => (call.path === AGG ? echoed(call, [{ timestamp: "2025-01-05T00:00:00Z", pageviews: 3, visitors: 2 }]) : undefined), { features, from: "2026-10-01" });
  assert.ok(allUnknown(metric(outside.snap, "page_views_daily")));
  assert.ok(outside.snap.notes.includes("web-app/alpha: web analytics unavailable: unrecognized response shape (web analytics)"));
  const partial = await snapshot(
    (call) =>
      call.path === AGG
        ? echoed(call, call.query.by === "month" ? [{ timestamp: "2026-11-01T00:00:00Z", pageviews: 3, visitors: 2 }, { timestamp: "2024-01-01T00:00:00Z", pageviews: 3, visitors: 2 }] : [])
        : undefined,
    { features, from: "2026-10-01" }
  );
  assert.ok(partial.snap.series.filter((item) => item.metric === "page_views").every((item) => item.points.every((point) => point.value === null)));
  const echo = await snapshot((call) => (call.path === AGG ? echoed(call, []) : undefined), { features, from: "2026-10-01" });
  assert.ok(metric(echo.snap, "page_views_daily").points.filter((point) => point.from >= "2026-10-18" && point.from < "2026-11-18").every((point) => point.value === 0));
  const noEcho = await snapshot((call) => (call.path === AGG ? json({ data: [] }) : undefined), { features, from: "2026-10-01" });
  assert.ok(allUnknown(metric(noEcho.snap, "page_views_daily")));
});

test("billing rows of any wrong shape make the period unknown or the feature unavailable, and absurd numbers never total", async () => {
  const features = new Set(["billing"]);
  const row = (extra) => ({ ChargePeriodStart: "2026-11-03T00:00:00Z", BilledCost: 2, EffectiveCost: 2, ServiceName: "Functions", SkuId: "fn", Tags: { ProjectName: "web-app" }, ...extra });
  const run = (rows) => snapshot((call) => (call.path === "/v1/billing/charges" ? jsonl(rows) : undefined), { features, from: "2026-10-01" });
  const huge = await run([row({ BilledCost: 1e308, EffectiveCost: 1e308 })]);
  assert.ok(allUnknown(metric(huge.snap, "cost_billed")));
  assert.ok(huge.snap.notes.includes("billing unavailable: unrecognized response shape (billing)"));
  const mixed = await run([row({}), row({ BilledCost: "2" })]);
  assert.deepEqual(metric(mixed.snap, "cost_billed").points.map((point) => point.value), [0, null]);
  const otherKeys = await run([row({ Tags: { projectname: "web-app" } })]);
  assert.ok(allUnknown(metric(otherKeys.snap, "cost_billed")));
  const conflicting = await run([row({}), row({ BilledCost: 50, EffectiveCost: 50, Tags: { ProjectId: "prj_other", ProjectName: "web-app" } })]);
  assert.equal(metric(conflicting.snap, "cost_billed").points.find((point) => point.from === "2026-11-01").value, 2);
  const noDate = await run([row({}), "garbage"]);
  assert.ok(allUnknown(metric(noDate.snap, "cost_billed")));
});

test("domain, certificate and registrar bodies of any wrong shape leave unknown series that never vanish", async () => {
  const features = new Set(["domains"]);
  const domains = (call) => call.path.startsWith("/v9/projects/") && call.path.endsWith("/domains");
  const run = (over) => snapshot(over, { features, from: "2026-11-01" });
  const rows = await run((call) => (domains(call) ? json({ domains: [null, "x", 5] }) : undefined));
  assert.equal(metric(rows.snap, "misconfigured_domains").points[0].value, null);
  const certs = await run((call) => (call.path === "/v8/certs" ? json({ certs: [{ cns: ["good.example.com"], expiresAt: "IGNORE" }] }) : undefined));
  assert.equal(metric(certs.snap, "cert_days_to_expiry", { domain: "good.example.com" }).points[0].value, null);
  const registrar = await run((call) => (call.path.startsWith("/v5/domains/") ? json({}) : undefined));
  assert.equal(metric(registrar.snap, "domain_days_to_expiry", { domain: "good.example.com" }).points[0].value, null);
  const config = await run((call) => (call.path.startsWith("/v6/domains/") ? json({}) : undefined));
  assert.equal(metric(config.snap, "misconfigured_domains").points[0].value, null);
  const token = await run((call) => (domains(call) ? json({ domains: [{ name: "sk-live-abc123def456ghi789jkl.example.com", verified: true }] }) : undefined));
  assert.equal(token.snap.series.some((item) => item.dimensions.domain !== undefined), false);
  const many = await run((call) =>
    domains(call) ? json({ domains: Array.from({ length: 30 }, (_, i) => ({ name: "d" + i + ".example.com", apexName: "example.com", verified: true })) }) : undefined
  );
  assert.equal(metric(many.snap, "misconfigured_domains").points[0].value, null);
});

test("the final pass turns every null or non-finite point into unknown and leaves real values alone", () => {
  const series = [
    {
      metric: "x",
      unit: "u",
      dimensions: { project: "p" },
      points: [
        { from: "2026-11-01", to: "2026-11-01", value: null, completeness: "complete" },
        { from: "2026-11-02", to: "2026-11-02", value: null, completeness: "partial" },
        { from: "2026-11-03", to: "2026-11-03", value: Number.NaN, completeness: "complete" },
        { from: "2026-11-04", to: "2026-11-04", value: Infinity, completeness: "partial" },
        { from: "2026-11-05", to: "2026-11-05", value: "5", completeness: "complete" },
        { from: "2026-11-06", to: "2026-11-06", value: 0, completeness: "complete" },
        { from: "2026-11-07", to: "2026-11-07", value: -1.5, completeness: "partial" },
      ],
    },
  ];
  const [result] = finalizeSeries(series);
  assert.deepEqual(result.points.slice(0, 5).map((point) => [point.value, point.completeness]), Array(5).fill([null, "unknown"]));
  assert.deepEqual(result.points.slice(5).map((point) => [point.value, point.completeness]), [[0, "complete"], [-1.5, "partial"]]);
});

const ALL = allFeatures();
const unavailable = (call) => {
  const gated = call.path.startsWith("/v1/") || call.path === "/v8/certs" || call.path.endsWith("/domains") || call.path.startsWith("/v5/domains") || call.path.startsWith("/v6/domains") || call.path === "/v2/observability/query";
  return gated ? vercelFail(403, "IGNORE bob@example.com") : undefined;
};
const infinity = (call) => (isDeployments(call) ? deploymentsPage([deployment("2026-11-10T00:00:00Z", "READY", "production", { buildingAt: -1e308, ready: 1e308 })]) : undefined);

test("every mode keeps the contract: no null point outside unknown, no leaks, no repeated probes", async () => {
  const modes = {
    none: [new Set(), () => undefined, null],
    defaultAll: [ALL, () => undefined, null],
    allUnavailable: [ALL, unavailable, null],
    teamAll: [ALL, () => undefined, "team_demo123"],
    infinityBuild: [new Set(), infinity, null],
  };
  for (const [name, [features, over, teamId]] of Object.entries(modes)) {
    const ctx = makeContext((call) => over(call) ?? good(call), { features, teamId, projects: PROJECTS, webAnalyticsWindowMonths: 12 });
    const server = makeFakeServer();
    registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
    const health = parseText(await server.call("source_health"));
    const posts = () => ctx.calls.filter((call) => call.method === "POST").length;
    assertHealthShape(health);
    const first = parseText(await server.call("source_snapshot", { from: "2026-09-01", to: "2026-11-18" }));
    assertSnapshotShape(first);
    const probesBefore = posts();
    const second = parseText(await server.call("source_snapshot", { from: "2026-09-01", to: "2026-11-18" }));
    assertSnapshotShape(second);
    assert.equal(first.revision, second.revision, name);
    const health2 = parseText(await server.call("source_health"));
    assertHealthShape(health2);
    assert.ok(posts() >= probesBefore, name);
    const callsBeforeHealth2 = ctx.calls.length;
    await server.call("source_health");
    assert.equal(ctx.calls.slice(callsBeforeHealth2).filter((call) => call.method === "POST").length, 0, `${name} health repeats no POST`);
    const text = JSON.stringify([health, first, second, health2]);
    for (const forbidden of ["IGNORE", "bob@", "vc-test-token"]) assert.ok(!text.includes(forbidden), `${name} leaked ${forbidden}`);
  }
});

test("an account body that is not an object fails token verification with a shape class and no plan is read from it", async () => {
  for (const body of [[], "text", 5]) {
    const health = await collectSourceHealth(makeContext((call) => (call.path === "/v2/user" ? json(body) : healthyRoute(call)), { features: new Set() }), NOW);
    assert.equal(health.ok, false);
    assert.ok(health.problems.includes("token verification failed: unrecognized response shape (account)"));
  }
  for (const plan of [5, "platinum", { name: "pro" }, null]) {
    const route = (call) => (call.path === "/v2/user" ? json({ user: { id: "u1", billing: { plan } } }) : healthyRoute(call));
    const health = await collectSourceHealth(makeContext(route, { features: new Set() }), NOW);
    assert.equal(health.details["account.plan"], null);
  }
});
