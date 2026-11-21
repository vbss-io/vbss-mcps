import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { registerTools } from "../src/tools.js";
import {
  assertHealthShape,
  assertSnapshotShape,
  dayRow,
  gqlRows,
  healthyRoute,
  json,
  makeContext,
  makeFakeServer,
  makeFetch,
  NOW,
  parseText,
  restFail,
  TOKEN,
  ZONE_A,
  ZONE_B,
} from "./helpers.js";

function register(route, options) {
  const ctx = makeContext(route, options);
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
  return { server, ctx };
}

const ALL_TOOLS = [
  "billing_summary",
  "host_traffic",
  "list_zones",
  "r2_usage",
  "security_events",
  "source_health",
  "source_snapshot",
  "ssl_certificates",
  "zone_traffic",
];

test("registers the original four tools and the new read-only tools", () => {
  const { server } = register(healthyRoute);
  assert.deepEqual([...server.tools.keys()].sort(), ALL_TOOLS);
});

test("list_zones returns only configured zones and reports a failing zone inline", async () => {
  const { server, ctx } = register((call) =>
    call.path === `/zones/${ZONE_B}` ? restFail(403, `denied ${TOKEN}`, 9109) : healthyRoute(call)
  );
  const result = await server.call("list_zones");
  const { zones } = parseText(result);
  assert.equal(zones.length, 2);
  assert.deepEqual(zones[0], { zoneTag: ZONE_A, project: "alpha", name: "example.test", status: "active", plan: "Free" });
  assert.equal(zones[1].project, "beta");
  assert.equal(zones[1].error, "permission denied (/zones/:id)");
  assert.ok(!result.content[0].text.includes(TOKEN));
  assert.deepEqual(ctx.calls.map((call) => call.path), [`/zones/${ZONE_A}`, `/zones/${ZONE_B}`]);
});

test("zone_traffic returns daily rows and totals for a configured zone", async () => {
  const { server } = register((call) =>
    call.path === "/graphql" ? gqlRows([dayRow("2026-10-01", 1), dayRow("2026-10-02", 2)]) : healthyRoute(call)
  );
  const output = parseText(await server.call("zone_traffic", { zone: ZONE_A, from: "2026-10-01", to: "2026-10-31" }));
  assert.equal(output.zone, ZONE_A);
  assert.equal(output.project, "alpha");
  assert.equal(output.dayCount, 2);
  assert.deepEqual(output.totals, { requests: 300, cachedRequests: 180, pageViews: 30, uniques: 15, threats: 3, bytes: 3000 });
  assert.deepEqual(output.notes, []);
});

test("zone_traffic refuses unconfigured zones and invalid ranges without calling the API", async () => {
  const { server, ctx } = register(healthyRoute);
  const unknown = await server.call("zone_traffic", { zone: "ffff", from: "2026-10-01", to: "2026-10-31" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /not configured.*aaaa1111/);
  const reversed = await server.call("zone_traffic", { zone: ZONE_A, from: "2026-10-31", to: "2026-10-01" });
  assert.equal(reversed.isError, true);
  assert.match(reversed.content[0].text, /before from/);
  const tooLong = await server.call("zone_traffic", { zone: ZONE_A, from: "2024-01-01", to: "2026-10-01" });
  assert.match(tooLong.content[0].text, /maximum is 400/);
  assert.equal(ctx.calls.length, 0);
});

test("zone_traffic surfaces partial failures as notes and total failure as a redacted error", async () => {
  const partial = register((call) =>
    call.body.variables.from === "2026-10-01"
      ? json({ data: null, errors: [{ message: "window rejected" }] })
      : gqlRows([dayRow("2026-11-03")])
  );
  const output = parseText(await partial.server.call("zone_traffic", { zone: ZONE_A, from: "2026-10-01", to: "2026-11-18" }));
  assert.equal(output.dayCount, 1);
  assert.match(output.notes[0], /analytics query failed for 2026-10: graphql error \(1\)/);

  const failing = register(() => restFail(401, `Bearer ${TOKEN} rejected`, 1000));
  const result = await failing.server.call("zone_traffic", { zone: ZONE_A, from: "2026-10-01", to: "2026-10-31" });
  assert.equal(result.isError, true);
  assert.ok(!result.content[0].text.includes(TOKEN));
  assert.match(result.content[0].text, /unauthorized \(graphql\)/);
});

test("source_health and source_snapshot tools return contract documents", async () => {
  const { server } = register((call) =>
    call.path === "/graphql" ? gqlRows([dayRow("2026-10-12"), dayRow("2026-11-05")]) : healthyRoute(call)
  );
  const health = parseText(await server.call("source_health"));
  assertHealthShape(health);
  assert.equal(health.ok, true);
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-10-01", to: "2026-11-18" }));
  assertSnapshotShape(snapshot);
  assert.equal(snapshot.series.filter((s) => s.metric === "requests").length, 2);
});

test("source_snapshot returns an error result for an invalid range", async () => {
  const { server } = register(healthyRoute);
  const result = await server.call("source_snapshot", { from: "not-a-date", to: "2026-11-18" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Invalid from/);
});

test("source_health returns an error result when the health collection itself throws", async () => {
  const ctx = makeContext(healthyRoute);
  ctx.config.zones = null;
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config });
  const result = await server.call("source_health");
  assert.equal(result.isError, true);
});

test("createServer wires config, client and tools over an in-memory MCP session", async () => {
  const { fetchImpl, calls } = makeFetch(healthyRoute);
  const server = createServer({
    env: { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ZONES: `${ZONE_A}:alpha` },
    fetchImpl,
    now: () => NOW,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), ALL_TOOLS);
  const health = await client.callTool({ name: "source_health", arguments: {} });
  assert.equal(JSON.parse(health.content[0].text).ok, true);
  assert.ok(calls.length > 0);
  await client.close();
});

test("createServer fails fast without the token", () => {
  assert.throws(() => createServer({ env: { CLOUDFLARE_ZONES: "a:b" } }), /CLOUDFLARE_API_TOKEN/);
});
