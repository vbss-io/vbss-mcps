import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { registerTools } from "../src/tools.js";
import { createEnv, jsonResponse, makeFakeServer, parseText, searchRows, TEST_KEYS, TEST_TOKEN } from "./helpers.js";

function setup(options) {
  const env = createEnv(options);
  const server = makeFakeServer();
  registerTools(server, env.ctx);
  return { env, server };
}

test("registers search_analytics, source_health and source_snapshot only", () => {
  const { server } = setup();
  assert.deepEqual([...server.tools.keys()], ["search_analytics", "source_health", "source_snapshot"]);
  assert.match(server.tools.get("search_analytics").description, /https:\/\/www\.acme\.test\/ \(acme-site\), sc-domain:globex\.test \(globex-app\)/);
});

test("the search_analytics schema only accepts allowlisted dimensions and a capped rowLimit", () => {
  const { server } = setup();
  const schema = z.object(server.tools.get("search_analytics").schema);
  const base = { site: "acme-site", from: "2026-10-01", to: "2026-10-31" };
  assert.equal(schema.safeParse(base).success, true);
  assert.equal(schema.safeParse({ ...base, dimensions: ["query", "page", "date", "country", "device"] }).success, true);
  assert.equal(schema.safeParse({ ...base, dimensions: ["searchAppearance"] }).success, false);
  assert.equal(schema.safeParse({ ...base, rowLimit: 500 }).success, true);
  assert.equal(schema.safeParse({ ...base, rowLimit: 100000 }).success, false);
  assert.equal(schema.safeParse({ ...base, rowLimit: 0 }).success, false);
});

test("search_analytics returns rows as JSON text", async () => {
  const { server, env } = setup({ api: async () => searchRows([[["2026-10-01"], 3, 30, 0.1, 6]]) });
  const result = await server.call("search_analytics", {
    site: "https://www.acme.test/",
    from: "2026-10-01",
    to: "2026-10-01",
    dimensions: ["date"],
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(parseText(result).rows, [{ date: "2026-10-01", clicks: 3, impressions: 30, ctr: 0.1, position: 6 }]);
  assert.equal(env.apiCalls.length, 1);
});

test("search_analytics maps validation errors to an error result without calling the API", async () => {
  const { server, env } = setup();
  const result = await server.call("search_analytics", { site: "https://evil.test/", from: "2026-10-01", to: "2026-10-01" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^Error: Site "https:\/\/evil\.test\/" is not allowed/);
  assert.equal(env.apiCalls.length, 0);
});

test("errors are redacted before they reach the client", async () => {
  const { server } = setup({
    api: async () => jsonResponse(500, { error: { message: `boom Bearer ${TEST_TOKEN} ${TEST_KEYS.privateKey}` } }),
  });
  const result = await server.call("search_analytics", { site: "acme-site", from: "2026-10-01", to: "2026-10-01" });
  assert.equal(result.isError, true);
  assert.ok(!result.content[0].text.includes(TEST_TOKEN));
  assert.ok(!result.content[0].text.includes("PRIVATE KEY"));
  const snapshot = await server.call("source_snapshot", { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(snapshot.isError, undefined);
  assert.ok(!snapshot.content[0].text.includes(TEST_TOKEN));
});

test("source_health and source_snapshot return contract documents", async () => {
  const { server } = setup({
    api: async (call) => (call.method === "GET" ? { permissionLevel: "siteOwner" } : searchRows([[[], 1, 2, 0.5, 3]])),
  });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.contractVersion, 1);
  assert.equal(health.ok, true);
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(snapshot.contractVersion, 1);
  assert.equal(snapshot.series.length, 8);
});

test("source tools report failures as error results", async () => {
  const { server } = setup();
  const snapshot = await server.call("source_snapshot", { from: "nope", to: "2026-11-01" });
  assert.equal(snapshot.isError, true);
  assert.match(snapshot.content[0].text, /from must be an ISO date/);
  const broken = setup();
  broken.env.ctx.config.sites = null;
  const health = await broken.server.call("source_health");
  assert.equal(health.isError, true);
});
