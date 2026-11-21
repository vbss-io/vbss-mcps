import assert from "node:assert/strict";
import test from "node:test";
import { registerTools } from "../src/tools.js";
import { createServer } from "../src/server.js";
import { json, makeConfig, makeContext, makeFakeServer, makeFs, parseText, STATE_DIR, TOKEN_A, TOKEN_B } from "./helpers.js";

function setup(options = {}) {
  const ctx = makeContext(options);
  const server = makeFakeServer();
  registerTools(server, { service: ctx.service, config: ctx.config, now: ctx.clock.now });
  return { ...ctx, server };
}

test("registers the five tools", () => {
  const { server } = setup();
  assert.deepEqual([...server.tools.keys()].sort(), ["history", "list_projects", "live_insights", "source_health", "source_snapshot"]);
});

test("list_projects shows budget and last collected day without calling the API", async () => {
  const { server, calls, service, config } = setup();
  await service.collectDaily(config.projects[0]);
  const result = parseText(await server.call("list_projects"));
  assert.equal(calls.length, 2);
  assert.deepEqual(result.projects[0], {
    key: "indigo",
    project: "alpha",
    requestsToday: 2,
    budget: 6,
    budgetLeft: 4,
    hardLimit: 10,
    lastCollectedDay: "2026-11-18",
    historyDays: 1,
  });
  assert.equal(result.projects[1].requestsToday, 0);
  assert.equal(result.projects[1].lastCollectedDay, null);
  assert.equal(calls.length, 2);
});

test("list_projects surfaces state errors as tool errors", async () => {
  const { server } = setup({ fs: makeFs({}, { dirs: ["/"] }) });
  const result = await server.call("list_projects");
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /does not exist either/);
});

test("live_insights returns parsed blocks, warns, strips URLs and reports budget", async () => {
  const { server, calls } = setup();
  const result = parseText(await server.call("live_insights", { project: "indigo", numOfDays: 2, dimensions: ["URL", "OS"] }));
  assert.deepEqual(calls[0].query, { numOfDays: "2", dimension1: "URL", dimension2: "OS" });
  assert.equal(result.source, "live");
  assert.equal(result.key, "indigo");
  assert.match(result.warning, /spends/);
  assert.deepEqual(result.budget, { used: 1, limit: 6, left: 5 });
  const traffic = result.metrics.find((block) => block.metric === "Traffic");
  assert.equal(traffic.rows[0].totalSessionCount, 1200);
  const popular = result.metrics.find((block) => block.metric === "PopularPages");
  assert.equal(popular.rows[0].url, "https://example.test/pricing");
  assert.doesNotMatch(JSON.stringify(result), /utm=1|#top|Jane/);
});

test("live_insights allowlists every dimension value", async () => {
  const route = () =>
    json([
      {
        metricName: "Traffic",
        information: [
          { totalSessionCount: "3", Source: "a.test/p?token=zz", Campaign: "x/y#frag", Medium: "pricing?email=a@b.co", URL: "https://s.test/a?b=1", Browser: "Chrome 119.0" },
        ],
      },
    ]);
  const { server } = setup({ route });
  const result = parseText(await server.call("live_insights", { project: "indigo", numOfDays: 1, dimensions: ["Source", "URL"] }));
  assert.deepEqual(result.metrics[0].rows[0], {
    totalSessionCount: 3,
    Source: "(redacted)",
    Campaign: "(redacted)",
    Medium: "(redacted)",
    URL: "https://s.test/a",
    Browser: "Chrome",
  });
  assert.doesNotMatch(JSON.stringify(result), /token=zz|frag|b=1|email/);
  assert.deepEqual(result.dropped, { blocks: 0, rows: 0, fields: 0, unrecognized: 0, deviceLabels: 0 });
  assert.deepEqual(result.notices, []);
});

test("live_insights resolves a project by label and rejects unknown, duplicate dimensions", async () => {
  const { server, calls } = setup();
  assert.equal(parseText(await server.call("live_insights", { project: "beta", numOfDays: 1, dimensions: [] })).key, "ridge-line");
  const unknown = await server.call("live_insights", { project: "nope", numOfDays: 1, dimensions: [] });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /not configured\. Configured: indigo, ridge-line/);
  const duplicate = await server.call("live_insights", { project: "alpha", numOfDays: 1, dimensions: ["OS", "OS"] });
  assert.match(duplicate.content[0].text, /distinct/);
  assert.equal(calls.length, 1);
});

test("live_insights with an ambiguous label asks for the key", async () => {
  const config = makeConfig({ projects: [{ key: "a", project: "same", token: TOKEN_A }, { key: "b", project: "same", token: TOKEN_B }] });
  const { server } = setup({ config });
  const result = await server.call("live_insights", { project: "same", numOfDays: 1, dimensions: [] });
  assert.match(result.content[0].text, /matches several projects/);
});

test("live_insights falls back to the cache when the budget is exhausted", async () => {
  const { server, calls } = setup({ config: makeConfig({ dailyBudget: 3 }) });
  const args = { project: "indigo", numOfDays: 1, dimensions: ["Device"] };
  await server.call("live_insights", args);
  const cached = parseText(await server.call("live_insights", args));
  assert.equal(cached.source, "cache");
  assert.match(cached.note, /budget exhausted/);
  assert.equal(cached.budget.left, 2);
  assert.equal(calls.length, 1);
  const uncached = await server.call("live_insights", { ...args, dimensions: ["OS"] });
  assert.equal(uncached.isError, true);
  assert.equal(calls.length, 1);
});

test("live_insights errors never leak the token", async () => {
  const { server } = setup({ route: () => json({ message: `denied for ${TOKEN_A}` }, { status: 401 }) });
  const result = await server.call("live_insights", { project: "indigo", numOfDays: 1, dimensions: [] });
  assert.equal(result.isError, true);
  assert.doesNotMatch(result.content[0].text, new RegExp(TOKEN_A));
});

test("history returns stored entries inside the range without API calls", async () => {
  const { server, calls, service, config, clock } = setup();
  await service.collectDaily(config.projects[0]);
  clock.set("2026-11-19T12:00:00Z");
  await service.collectDaily(config.projects[0]);
  const before = calls.length;
  const result = parseText(await server.call("history", { project: "indigo", from: "2026-11-18", to: "2026-11-30" }));
  assert.equal(result.count, 1);
  assert.equal(result.days[0].day, "2026-11-18");
  assert.equal(result.days[0].totals.sessions, 1200);
  assert.equal(calls.length, before);
  const empty = parseText(await server.call("history", { project: "indigo", from: "2026-01-01", to: "2026-01-31" }));
  assert.equal(empty.count, 0);
  const invalid = await server.call("history", { project: "indigo", from: "2026-02-01", to: "2026-01-01" });
  assert.equal(invalid.isError, true);
});

test("source_health and source_snapshot tools return contract documents", async () => {
  const { server } = setup();
  const health = parseText(await server.call("source_health"));
  assert.equal(health.contractVersion, 1);
  assert.equal(health.ok, true);
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-17", to: "2026-11-18" }));
  assert.equal(snapshot.contractVersion, 1);
  assert.ok(snapshot.series.length > 0);
  const bad = await server.call("source_snapshot", { from: "bad", to: "2026-11-18" });
  assert.equal(bad.isError, true);
});

test("source tools surface state failures as errors", async () => {
  const { server } = setup({ fs: makeFs({}, { dirs: ["/"] }) });
  assert.equal((await server.call("source_health")).isError, true);
  assert.equal((await server.call("source_snapshot", { from: "2026-11-17", to: "2026-11-18" })).isError, true);
  assert.equal((await server.call("history", { project: "indigo", from: "2026-11-17", to: "2026-11-18" })).isError, true);
});

test("createServer wires config, fake fetch and fake fs without network", () => {
  const server = createServer({
    env: {
      CLARITY_PROJECTS: "indigo:alpha",
      CLARITY_INDIGO_TOKEN: TOKEN_A,
      CLARITY_STATE_DIR: STATE_DIR,
    },
    fetchImpl: async () => json([]),
    fs: makeFs(),
  });
  assert.ok(server);
  assert.throws(() => createServer({ env: {} }), /CLARITY_PROJECTS is required/);
});
