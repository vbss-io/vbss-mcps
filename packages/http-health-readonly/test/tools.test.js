import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { makeClock, makeRequest, parseText, tempBase, validToFor } from "./helpers.js";

const URL_WITH_SECRET = "https://api.example.test/status?token=supersecret";

async function connect(temp, route, extraEnv = {}) {
  const clock = makeClock();
  const fake = makeRequest((call, count) => route(call, count, clock));
  const env = {
    HEALTH_TARGETS: `api|${URL_WITH_SECRET}|proj-a;web|https://web.example.test/|proj-b|200|ok`,
    HEALTH_STATE_DIR: temp.dir,
    HEALTH_TIMEOUT_MS: "1000",
    ...extraEnv,
  };
  const server = createServer({ env, request: fake.request, now: clock.date, clock: clock.now });
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, clock, calls: fake.calls };
}

const healthyRoute = (call, count, clock) => ({
  status: 200,
  chunks: ["all ok"],
  cert: { valid_to: validToFor(clock.now(), 60) },
});

async function callTool(client, name, args = {}) {
  return client.callTool({ name, arguments: args });
}

test("the server registers the five tools", async () => {
  const temp = tempBase("tools-list");
  try {
    const { client } = await connect(temp, healthyRoute);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["check_now", "history", "list_targets", "source_health", "source_snapshot"]);
  } finally {
    temp.cleanup();
  }
});

test("list_targets makes no request and never prints the query string", async () => {
  const temp = tempBase("tools-targets");
  try {
    const { client, calls } = await connect(temp, healthyRoute);
    const result = await callTool(client, "list_targets");
    const { targets } = parseText(result);
    assert.equal(targets.length, 2);
    assert.equal(targets[0].url, "https://api.example.test/status");
    assert.equal(targets[1].expectBodyRegex, "ok");
    assert.ok(!result.content[0].text.includes("supersecret"));
    assert.equal(calls.length, 0);
  } finally {
    temp.cleanup();
  }
});

test("check_now runs all or one target, records them and keeps the query string out of the output", async () => {
  const temp = tempBase("tools-check");
  try {
    const { client, calls } = await connect(temp, healthyRoute);
    const all = await callTool(client, "check_now");
    const body = parseText(all);
    assert.equal(body.results.length, 2);
    assert.ok(body.results.every((item) => item.ok && item.recorded && item.status === 200 && item.tlsDaysToExpiry === 60));
    assert.ok(!all.content[0].text.includes("supersecret"));
    assert.equal(calls[0].url.search, "?token=supersecret");
    const one = parseText(await callTool(client, "check_now", { target: "web" }));
    assert.equal(one.results.length, 1);
    assert.equal(one.results[0].target, "web");
    const missing = await callTool(client, "check_now", { target: "nope" });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /not configured/);
  } finally {
    temp.cleanup();
  }
});

test("history summarises stored checks and validates its arguments", async () => {
  const temp = tempBase("tools-history");
  try {
    const { client, clock } = await connect(temp, (call, count, c) =>
      count % 2 === 0 ? { error: "ECONNREFUSED" } : healthyRoute(call, count, c)
    );
    await callTool(client, "check_now", { target: "api" });
    clock.advance(60000);
    await callTool(client, "check_now", { target: "api" });
    const result = parseText(await callTool(client, "history", { target: "api", from: "2026-11-18", to: "2026-11-18", limit: 10 }));
    assert.equal(result.totalChecks, 2);
    assert.equal(result.days[0].uptime_pct, 50);
    assert.deepEqual(result.checks.map((item) => item.errorClass), [null, "connect"]);
    const bad = await callTool(client, "history", { target: "api", from: "2026-11-18", to: "2026-11-01" });
    assert.equal(bad.isError, true);
    const unknown = await callTool(client, "history", { target: "zzz", from: "2026-11-01", to: "2026-11-02" });
    assert.match(unknown.content[0].text, /not configured/);
  } finally {
    temp.cleanup();
  }
});

test("source_health and source_snapshot expose contract v1 documents", async () => {
  const temp = tempBase("tools-source");
  try {
    const { client } = await connect(temp, healthyRoute);
    const health = parseText(await callTool(client, "source_health"));
    assert.equal(health.contractVersion, 1);
    assert.equal(health.ok, true);
    assert.equal(health.credential.state, "valid");
    const snapshot = parseText(await callTool(client, "source_snapshot", { from: "2026-11-17", to: "2026-11-18" }));
    assert.equal(snapshot.contractVersion, 1);
    assert.equal(snapshot.rawRef, null);
    assert.equal(snapshot.series.length, 12);
    const today = snapshot.series.find((item) => item.metric === "checks" && item.dimensions.target === "api").points;
    assert.deepEqual([today[0].completeness, today[1].completeness, today[1].value], ["unknown", "partial", 1]);
    const bad = await callTool(client, "source_snapshot", { from: "nope", to: "2026-11-18" });
    assert.equal(bad.isError, true);
    assert.ok(!JSON.stringify(health).includes("supersecret"));
    assert.ok(!JSON.stringify(snapshot).includes("supersecret"));
  } finally {
    temp.cleanup();
  }
});

test("source_health failure is reported as a tool error when the state directory cannot be created", async () => {
  const temp = tempBase("tools-nostate");
  try {
    const { client } = await connect(temp, healthyRoute, { HEALTH_STATE_DIR: `${temp.base}/missing/deeper` });
    const result = await callTool(client, "source_health");
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /does not exist/);
    const snapshot = await callTool(client, "source_snapshot", { from: "2026-11-17", to: "2026-11-18" });
    assert.equal(snapshot.isError, true);
  } finally {
    temp.cleanup();
  }
});

test("createServer fails fast on invalid configuration", () => {
  assert.throws(() => createServer({ env: {} }), /HEALTH_TARGETS is required/);
});
