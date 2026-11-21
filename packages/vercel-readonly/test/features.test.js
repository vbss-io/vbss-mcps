import { test } from "node:test";
import assert from "node:assert/strict";
import { collectCapabilities, collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { registerTools } from "../src/tools.js";
import {
  allFeatures,
  assertHealthShape,
  assertSnapshotShape,
  builtDeployment,
  deploymentsPage,
  healthyRoute,
  json,
  jsonl,
  makeContext,
  makeFakeServer,
  NOW,
  parseText,
  TEAM,
  TOKEN,
  vercelFail,
} from "./helpers.js";

const DAY = 86400000;

function fullRoute(overrides = {}) {
  return (call) => {
    const key = `${call.method} ${call.path}`;
    if (overrides[key]) return overrides[key](call);
    if (call.path === "/v7/deployments") {
      return deploymentsPage(
        call.query.state === "ERROR"
          ? [
              builtDeployment("2026-11-16T10:00:00Z", {
                state: "ERROR",
                errorCode: "BUILD_FAILED",
                oom: true,
                extra: { errorMessage: "leak /srv/app", creator: { email: "dev@example.test" }, meta: { githubCommitMessage: "private" } },
              }),
            ]
          : [builtDeployment("2026-11-17T10:00:00Z", { seconds: 45 })]
      );
    }
    if (call.path === "/v1/query/web-analytics/visits/count") return json({ data: { pageviews: 1, visitors: 1 } });
    if (call.path === "/v1/query/web-analytics/visits/aggregate") {
      return json({ data: call.query.by === "month" ? [{ timestamp: "2026-11-01T00:00:00Z", pageviews: 8, visitors: 5 }] : [{ timestamp: "2026-11-17T00:00:00Z", pageviews: 3, visitors: 2 }] });
    }
    if (call.path === "/v1/query/web-analytics/events/aggregate") return json({ data: [{ eventName: "signup", count: 2 }] });
    if (call.path === "/v1/billing/charges") {
      return jsonl([{ ChargePeriodStart: "2026-11-03T00:00:00Z", BilledCost: 2, EffectiveCost: 2, ServiceName: "Functions", SkuId: "fn", Tags: { ProjectId: "prj_web-app" } }]);
    }
    if (call.path === "/v9/projects/prj_web-app/domains" || call.path === "/v9/projects/prj_bbb222/domains") {
      return json({ domains: [{ name: "app.example.com", apexName: "example.com", verified: true }] });
    }
    if (call.path === "/v6/domains/app.example.com/config") return json({ misconfigured: false, configuredBy: "A" });
    if (call.path === "/v5/domains/example.com") return json({ domain: { expiresAt: NOW.getTime() + 9.5 * DAY, creator: { email: "owner@example.test" } } });
    if (call.path === "/v8/certs") return json({ certs: [{ cns: ["app.example.com"], expiresAt: NOW.getTime() + 20.5 * DAY }] });
    if (call.path === "/v2/observability/query") {
      return json({ data: [{ timestamp: "2026-11-17T00:00:00Z", value: 11 }] });
    }
    return healthyRoute(call);
  };
}

function context(route, extra = {}) {
  return makeContext(route, { features: allFeatures(), webAnalyticsWindowMonths: 12, ...extra });
}

test("source_health reports every optional capability as available when the probes answer", async () => {
  const ctx = context(fullRoute());
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.deepEqual(health.problems, []);
  for (const key of ["web-analytics", "billing", "domains", "observability"]) assert.equal(health.details[`capability.${key}`], "available", key);
  assert.equal(health.details["capability.certificates"], "available");
  assert.equal(health.details["capability.speedInsights"], "available");
  assert.equal(health.details.webAnalytics, "available");
  assert.equal(health.details["webAnalytics.windowMonths"], 12);
  assert.equal(health.details["webAnalytics.windowSource"], "env");
  assert.equal(health.details.deploymentsApi, "v7");
  assert.ok(ctx.calls.filter((call) => call.method !== "GET").every((call) => call.method === "POST" && call.path === "/v2/observability/query"));
  assert.ok(!JSON.stringify(health).includes(TOKEN));
});

test("source_health reports each unavailable capability with its error class and stays ok", async () => {
  const gated = fullRoute({
    "GET /v1/query/web-analytics/visits/count": () => vercelFail(403, "private text", { code: "forbidden" }),
    "GET /v1/billing/charges": () => vercelFail(403, "private text", { code: "forbidden" }),
    "GET /v8/certs": () => vercelFail(404, "private text", { code: "not_found" }),
    "POST /v2/observability/query": () => vercelFail(402, "private text", { code: "payment_required" }),
  });
  const health = await collectSourceHealth(context(gated), NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.equal(health.details["capability.web-analytics"], "unavailable: permission denied (web analytics)");
  assert.equal(health.details["capability.billing"], "unavailable: permission denied (billing)");
  assert.equal(health.details["capability.certificates"], "unavailable: not found (certificates)");
  assert.equal(health.details["capability.observability"], "unavailable: plan does not include (observability core)");
  assert.equal(health.details["capability.speedInsights"], "unavailable: plan does not include (observability speed)");
  assert.equal(health.details["capability.domains"], "available");
  assert.ok(!JSON.stringify(health).includes("private text"));
});

test("source_health marks disabled features and skips probing them", async () => {
  const ctx = makeContext(fullRoute(), { features: new Set(["billing"]) });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.details["capability.web-analytics"], "disabled");
  assert.equal(health.details["capability.domains"], "disabled");
  assert.equal(health.details["capability.observability"], "disabled");
  assert.equal(health.details["capability.billing"], "available");
  assert.equal(health.details.webAnalytics, "disabled");
  assert.equal(ctx.calls.some((call) => call.path.startsWith("/v1/query") || call.path === "/v2/observability/query" || call.path === "/v8/certs"), false);
});

test("source_health leaves capabilities unknown when the token or the projects fail", async () => {
  const noToken = await collectSourceHealth(context(() => vercelFail(403, "no", { invalidToken: true })), NOW);
  assert.equal(noToken.details["capability.billing"], "unknown: no reachable project");
  assert.equal(noToken.details.webAnalytics, "unknown: no reachable project");
  const noProject = await collectSourceHealth(
    context((call) => (call.path.startsWith("/v9/projects/") ? vercelFail(404, "nf", { code: "not_found" }) : fullRoute()(call))),
    NOW
  );
  assert.equal(noProject.details["capability.domains"], "unknown: no reachable project");
  assert.equal(noProject.ok, false);
});

test("source_health reads the plan and uses it for the web analytics window", async () => {
  const route = fullRoute({ [`GET /v2/teams/${TEAM}`]: () => json({ id: TEAM, slug: "demo", billing: { plan: "Pro" } }) });
  const health = await collectSourceHealth(context(route, { teamId: TEAM, webAnalyticsWindowMonths: null }), NOW);
  assert.equal(health.details["account.plan"], "pro");
  assert.equal(health.details["webAnalytics.windowMonths"], 12);
  assert.equal(health.details["webAnalytics.windowSource"], "plan");
  const user = await collectSourceHealth(context(fullRoute({ "GET /v2/user": () => json({ user: { id: "u1", billing: { plan: "hobby" } } }) }), { webAnalyticsWindowMonths: null }), NOW);
  assert.equal(user.details["account.plan"], "hobby");
  assert.equal(user.details["webAnalytics.windowMonths"], 1);
  const odd = await collectSourceHealth(context(fullRoute({ "GET /v2/user": () => json({ user: { id: "u1", billing: { plan: 5 } } }) })), NOW);
  assert.equal(odd.details["account.plan"], null);
});

test("an observability probe that cannot resolve the account is unavailable, not a crash", async () => {
  const route = fullRoute({ "GET /v2/user": () => json({ user: { username: "x" } }) });
  let calls = 0;
  const health = await collectSourceHealth(
    context((call) => {
      calls += 1;
      return call.path === "/v2/user" && calls > 1 ? vercelFail(500, "boom") : route(call);
    }),
    NOW
  );
  assert.match(health.details["capability.observability"], /^unavailable: /);
});

test("the full snapshot stays contract-valid, sorted and free of personal data with every feature on", async () => {
  const ctx = context(fullRoute());
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const metrics = new Set(snapshot.series.map((item) => item.metric));
  for (const metric of [
    "deployments",
    "failed_deployments",
    "build_duration_avg_s",
    "build_duration_p95_s",
    "production_deployments",
    "page_views",
    "visitors",
    "page_views_daily",
    "custom_events",
    "cost_billed",
    "cost_effective",
    "misconfigured_domains",
    "domain_days_to_expiry",
    "cert_days_to_expiry",
    "function_invocations",
    "web_vitals_lcp_p75_ms",
  ]) {
    assert.ok(metrics.has(metric), metric);
  }
  const text = JSON.stringify(snapshot);
  for (const forbidden of ["dev@example.test", "owner@example.test", "private", "leak", TOKEN]) assert.ok(!text.includes(forbidden), forbidden);
  const again = await collectSourceSnapshot(context(fullRoute()), { from: "2026-11-01", to: "2026-11-18" }, new Date("2026-11-18T18:00:00Z"));
  assert.equal(again.revision, snapshot.revision);
  assert.ok(ctx.calls.filter((call) => call.method === "POST").every((call) => call.path === "/v2/observability/query"));
});

function register(route, extra = {}) {
  const ctx = context(route, extra);
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
  return { server, ctx };
}

test("plan_probe returns the capability map without secrets", async () => {
  const { server } = register(fullRoute());
  const output = parseText(await server.call("plan_probe"));
  assert.equal(output.contractVersion, 1);
  assert.equal(output.capabilities["capability.billing"], "available");
  assert.equal(output.capabilities.deploymentsApi, "v7");
  const denied = parseText(await register(() => vercelFail(403, "private", { invalidToken: true }).clone()).server.call("plan_probe"));
  assert.match(denied.capabilities["account.error"], /HTTP 403/);
  assert.equal(denied.capabilities["capability.billing"], "unknown: no reachable project");
  const noProject = parseText(
    await register((call) => (call.path.startsWith("/v9/projects/") ? vercelFail(404, "nf", { code: "not_found" }) : fullRoute()(call))).server.call("plan_probe")
  );
  assert.equal(noProject.capabilities["capability.domains"], "unknown: no reachable project");
});

test("list_failed_deployments returns error codes and the oom flag but no free text, creator or git metadata", async () => {
  const { server, ctx } = register(fullRoute());
  const result = await server.call("list_failed_deployments", { project: "web-app", limit: 5 });
  const output = parseText(result);
  assert.equal(output.count, 1);
  assert.deepEqual(output.deployments[0].errorCode, "BUILD_FAILED");
  assert.equal(output.deployments[0].outOfMemory, true);
  const text = result.content[0].text;
  for (const forbidden of ["leak", "dev@example.test", "private", "creator", "errorMessage"]) assert.ok(!text.includes(forbidden), forbidden);
  assert.equal(ctx.calls.find((call) => call.path === "/v7/deployments").query.state, "ERROR");
  const bad = await server.call("list_failed_deployments", { project: "nope", limit: 5 });
  assert.equal(bad.isError, true);
});

test("web_analytics_summary, billing_charges_summary, domain_health and observability_summary return aggregates", async () => {
  const { server } = register(fullRoute());
  const web = parseText(await server.call("web_analytics_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(web.window.months, 12);
  assert.ok(web.series.some((item) => item.metric === "page_views"));
  const billing = parseText(await server.call("billing_charges_summary", { from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(billing.projects[0].months[0].effectiveUsd, 2);
  const domains = parseText(await server.call("domain_health", { project: "web-app" }));
  assert.equal(domains.total, 1);
  assert.equal(domains.certificates, "available");
  assert.equal(domains.domains[0].certDaysToExpiry, 20);
  assert.equal(domains.domains[0].registrarDaysToExpiry, 9);
  assert.deepEqual(domains.problems, ["app.example.com: registration expires in 9 days"]);
  assert.ok(!("label" in domains.domains[0]));
  assert.ok(!JSON.stringify(domains).includes("owner@example.test"));
  const obs = parseText(await server.call("observability_summary", { project: "web-app", from: "2026-11-10", to: "2026-11-18" }));
  assert.ok(obs.series.some((item) => item.metric === "function_invocations"));
});

test("web_analytics_summary asks the plan when no window override is configured", async () => {
  const { server } = register(fullRoute({ "GET /v2/user": () => json({ user: { id: "u1", billing: { plan: "pro" } } }) }), { webAnalyticsWindowMonths: null });
  const web = parseText(await server.call("web_analytics_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" }));
  assert.deepEqual(web.window, { months: 12, source: "plan" });
});

test("tools of a disabled feature refuse to run and name the setting", async () => {
  const { server, ctx } = register(fullRoute(), { features: new Set() });
  for (const [name, args] of [
    ["web_analytics_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" }],
    ["billing_charges_summary", { from: "2026-11-01", to: "2026-11-18" }],
    ["domain_health", { project: "web-app" }],
    ["observability_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" }],
  ]) {
    const result = await server.call(name, args);
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /disabled \(VERCEL_FEATURES\)/);
  }
  assert.equal(ctx.calls.length, 0);
});

test("feature tools return redacted error results when the API fails", async () => {
  const { server } = register(() => vercelFail(500, `boom ${TOKEN}`, { code: "internal" }));
  for (const [name, args] of [
    ["web_analytics_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" }],
    ["billing_charges_summary", { from: "2026-11-01", to: "2026-11-18" }],
    ["domain_health", { project: "web-app" }],
    ["observability_summary", { project: "web-app", from: "2026-11-01", to: "2026-11-18" }],
    ["list_failed_deployments", { project: "web-app", limit: 3 }],
  ]) {
    const result = await server.call(name, args);
    assert.equal(result.isError, true, name);
    assert.ok(!result.content[0].text.includes(TOKEN));
  }
});

test("collectCapabilities tolerates a failing account lookup", async () => {
  const ctx = context(() => vercelFail(401, `bad ${TOKEN}`, { code: "unauthorized" }));
  const output = await collectCapabilities(ctx, NOW);
  assert.match(output.capabilities["account.error"], /HTTP 401/);
  assert.ok(!JSON.stringify(output).includes(TOKEN));
});
