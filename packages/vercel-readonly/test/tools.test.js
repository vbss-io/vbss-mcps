import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { registerTools } from "../src/tools.js";
import {
  assertHealthShape,
  assertSnapshotShape,
  deployment,
  deploymentsPage,
  healthyRoute,
  makeContext,
  makeFakeServer,
  makeFetch,
  NOW,
  parseText,
  TOKEN,
  vercelFail,
} from "./helpers.js";

const ALL_TOOLS = [
  "billing_charges_summary",
  "domain_health",
  "list_deployments",
  "list_failed_deployments",
  "list_projects",
  "observability_summary",
  "plan_probe",
  "source_health",
  "source_snapshot",
  "web_analytics_summary",
];

function register(route, options) {
  const ctx = makeContext(route, options);
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
  return { server, ctx };
}

test("registers the original tools and the new read-only ones", () => {
  const { server } = register(healthyRoute);
  assert.deepEqual([...server.tools.keys()].sort(), ALL_TOOLS);
});

test("list_projects returns only configured projects and reports a failing project inline", async () => {
  const { server, ctx } = register((call) =>
    call.path === "/v9/projects/prj_bbb222" ? vercelFail(403, `denied ${TOKEN}`) : healthyRoute(call)
  );
  const result = await server.call("list_projects");
  const { projects } = parseText(result);
  assert.equal(projects.length, 2);
  assert.equal(projects[0].key, "web-app");
  assert.equal(projects[0].project, "alpha");
  assert.equal(projects[0].id, "prj_web-app");
  assert.equal(projects[0].framework, "nextjs");
  assert.match(projects[1].error, /HTTP 403/);
  assert.ok(!result.content[0].text.includes(TOKEN));
  assert.deepEqual(ctx.calls.map((call) => call.path), ["/v9/projects/web-app", "/v9/projects/prj_bbb222"]);
});

test("list_deployments returns state, createdAt and target for a configured project", async () => {
  const { server, ctx } = register((call) =>
    call.path === "/v7/deployments"
      ? deploymentsPage([deployment("2026-11-17T10:00:00Z", "READY", "production"), deployment("2026-11-16T10:00:00Z", "ERROR", null)])
      : healthyRoute(call)
  );
  const output = parseText(await server.call("list_deployments", { project: "web-app", limit: 5 }));
  assert.equal(output.key, "web-app");
  assert.equal(output.projectId, "prj_web-app");
  assert.equal(output.count, 2);
  assert.equal(output.moreAvailable, false);
  assert.deepEqual(Object.keys(output.deployments[0]).sort(), ["createdAt", "id", "state", "target", "url"]);
  assert.equal(output.deployments[0].state, "READY");
  assert.equal(output.deployments[0].target, "production");
  assert.equal(output.deployments[1].target, null);
  assert.equal(output.deployments[0].createdAt, "2026-11-17T10:00:00.000Z");
  const listing = ctx.calls.find((call) => call.path === "/v7/deployments");
  assert.equal(listing.query.limit, "5");
  assert.equal(listing.query.projectId, "prj_web-app");
});

test("list_deployments accepts the project label and paginates up to the limit", async () => {
  const { server, ctx } = register((call, n) => {
    if (call.path !== "/v7/deployments") return healthyRoute(call);
    const page = n === 2 ? [deployment("2026-11-17T00:00:00Z"), deployment("2026-11-16T00:00:00Z")] : [deployment("2026-11-15T00:00:00Z"), deployment("2026-11-14T00:00:00Z")];
    return deploymentsPage(page, 7000 + n);
  });
  const output = parseText(await server.call("list_deployments", { project: "beta", limit: 3 }));
  assert.equal(output.key, "prj_bbb222");
  assert.equal(output.count, 3);
  assert.equal(output.moreAvailable, true);
  assert.equal(ctx.calls.filter((call) => call.path === "/v7/deployments").length, 2);
});

test("list_deployments refuses unconfigured and ambiguous projects without calling the API", async () => {
  const { server, ctx } = register(healthyRoute);
  const unknown = await server.call("list_deployments", { project: "other", limit: 5 });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /not configured.*web-app, prj_bbb222/);
  const shared = register(healthyRoute, {
    projects: [
      { key: "web-app", project: "alpha" },
      { key: "api-app", project: "alpha" },
    ],
  });
  const ambiguous = await shared.server.call("list_deployments", { project: "alpha", limit: 5 });
  assert.match(ambiguous.content[0].text, /matches several projects/);
  assert.equal(ctx.calls.length, 0);
  assert.equal(shared.ctx.calls.length, 0);
});

test("list_deployments returns a redacted error when the API fails", async () => {
  const { server } = register(() => vercelFail(401, `Bearer ${TOKEN} rejected`, { code: "unauthorized" }));
  const result = await server.call("list_deployments", { project: "web-app", limit: 5 });
  assert.equal(result.isError, true);
  assert.ok(!result.content[0].text.includes(TOKEN));
  assert.match(result.content[0].text, /HTTP 401/);
});

test("source_health and source_snapshot tools return contract documents", async () => {
  const { server } = register(healthyRoute);
  const health = parseText(await server.call("source_health"));
  assertHealthShape(health);
  assert.equal(health.ok, true);
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-10-01", to: "2026-11-18" }));
  assertSnapshotShape(snapshot);
  assert.equal(snapshot.series.length, 12);
});

test("source_snapshot returns an error result for an invalid range", async () => {
  const { server } = register(healthyRoute);
  const result = await server.call("source_snapshot", { from: "not-a-date", to: "2026-11-18" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Invalid from/);
});

test("source_health returns an error result when the health collection itself throws", async () => {
  const ctx = makeContext(healthyRoute);
  ctx.config.projects = null;
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config });
  const result = await server.call("source_health");
  assert.equal(result.isError, true);
});

test("createServer wires config, client and tools over an in-memory MCP session", async () => {
  const { fetchImpl, calls } = makeFetch(healthyRoute);
  const server = createServer({
    env: { VERCEL_TOKEN: TOKEN, VERCEL_PROJECTS: "web-app:alpha" },
    fetchImpl,
    now: () => NOW,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), ALL_TOOLS);
  const result = await client.callTool({ name: "list_deployments", arguments: { project: "web-app" } });
  assert.equal(JSON.parse(result.content[0].text).count, 2);
  assert.equal(calls.find((call) => call.path === "/v7/deployments").query.limit, "20");
  await client.close();
});

test("createServer fails fast without the token", () => {
  assert.throws(() => createServer({ env: { VERCEL_PROJECTS: "a:b" } }), /VERCEL_TOKEN/);
});
