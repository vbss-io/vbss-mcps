import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { registerTools } from "../src/tools.js";
import { createEnv, jsonResponse, makeFakeServer, parseText, reportRows, TEST_KEYS, TEST_TOKEN } from "./helpers.js";

function setup(options) {
  const env = createEnv(options);
  const server = makeFakeServer();
  registerTools(server, env.ctx);
  return { env, server };
}

test("registers the original three tools first and list_instrumentation after them", () => {
  const { server } = setup();
  assert.deepEqual([...server.tools.keys()], ["run_report", "source_health", "source_snapshot", "list_instrumentation"]);
  assert.match(server.tools.get("run_report").description, /111111111 \(acme-site\), 222222222 \(globex-app\)/);
});

test("the run_report schema only accepts allowlisted metrics and dimensions", () => {
  const { server } = setup();
  const schema = z.object(server.tools.get("run_report").schema);
  const base = { property: "acme-site", from: "2026-11-01", to: "2026-11-02", metrics: ["sessions"] };
  assert.equal(schema.safeParse(base).success, true);
  assert.equal(schema.safeParse({ ...base, metrics: ["bounceRate"] }).success, false);
  assert.equal(schema.safeParse({ ...base, metrics: [] }).success, false);
  assert.equal(schema.safeParse({ ...base, dimensions: ["userId"] }).success, false);
  assert.equal(schema.safeParse({ ...base, dimensions: ["date"], limit: 100 }).success, true);
  assert.equal(schema.safeParse({ ...base, limit: 100000 }).success, false);
});

test("run_report returns rows as JSON text", async () => {
  const { server, env } = setup({ api: async () => reportRows([[["20261101"], [7]]]) });
  const result = await server.call("run_report", {
    property: "111111111",
    from: "2026-11-01",
    to: "2026-11-01",
    metrics: ["activeUsers"],
    dimensions: ["date"],
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(parseText(result).rows, [{ date: "20261101", activeUsers: 7 }]);
  assert.equal(env.apiCalls.length, 1);
});

test("run_report maps validation errors to an error result without calling the API", async () => {
  const { server, env } = setup();
  const result = await server.call("run_report", {
    property: "555",
    from: "2026-11-01",
    to: "2026-11-01",
    metrics: ["activeUsers"],
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^Error: Property "555" is not allowed/);
  assert.equal(env.apiCalls.length, 0);
});

test("errors are redacted before they reach the client", async () => {
  const { server } = setup({
    api: async () => jsonResponse(500, { error: { message: `boom Bearer ${TEST_TOKEN} ${TEST_KEYS.privateKey}` } }),
  });
  const args = { property: "acme-site", from: "2026-11-01", to: "2026-11-01", metrics: ["activeUsers"] };
  const result = await server.call("run_report", args);
  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.ok(!text.includes(TEST_TOKEN));
  assert.ok(!text.includes("PRIVATE KEY"));
  const snapshot = await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-02" });
  assert.equal(snapshot.isError, undefined);
  assert.ok(!snapshot.content[0].text.includes(TEST_TOKEN));
});

test("source_health and source_snapshot return contract documents", async () => {
  const { server } = setup({ api: async () => reportRows([[["202611"], [1, 2, 3, 4]]]) });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.contractVersion, 1);
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(snapshot.contractVersion, 1);
  assert.equal(snapshot.series.length, 16);
});

test("source tools report failures as error results", async () => {
  const { server } = setup();
  const snapshot = await server.call("source_snapshot", { from: "nope", to: "2026-11-01" });
  assert.equal(snapshot.isError, true);
  assert.match(snapshot.content[0].text, /from must be an ISO date/);
  const brokenHealth = setup();
  brokenHealth.env.ctx.config.properties = null;
  const health = await brokenHealth.server.call("source_health");
  assert.equal(health.isError, true);
});
