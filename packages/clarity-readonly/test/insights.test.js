import assert from "node:assert/strict";
import test from "node:test";
import { BudgetExceededError } from "../src/insights.js";
import { json, makeConfig, makeContext, makeFs, PROJECTS, savedState, TOKEN_A, totalsPayload } from "./helpers.js";

const ENTRY = PROJECTS[0];
const OTHER = PROJECTS[1];
const QUERY = { numOfDays: 1, dimensions: [] };

test("the request ledger is persisted before each call and counts per project", async () => {
  const ctx = makeContext();
  await ctx.service.fetchInsights(ENTRY, QUERY);
  await ctx.service.fetchInsights(ENTRY, QUERY);
  await ctx.service.fetchInsights(OTHER, QUERY);
  const state = savedState(ctx.fs);
  assert.deepEqual(state.projects.indigo.ledger, { day: "2026-11-18", count: 2 });
  assert.deepEqual(state.projects["ridge-line"].ledger, { day: "2026-11-18", count: 1 });
});

test("the ledger is written before the network call", async () => {
  let countAtCallTime = null;
  const fs = makeFs();
  const ctx = makeContext({
    fs,
    route: () => {
      countAtCallTime = savedState(fs).projects.indigo.ledger.count;
      return json(totalsPayload());
    },
  });
  await ctx.service.fetchInsights(ENTRY, QUERY);
  assert.equal(countAtCallTime, 1);
});

test("never calls the API more than the budget and serves cache afterwards", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 3 }) });
  const results = [];
  for (let index = 0; index < 6; index++) results.push(await ctx.service.fetchInsights(ENTRY, QUERY));
  assert.equal(ctx.calls.length, 3);
  assert.deepEqual(results.map((result) => result.source), ["live", "live", "live", "cache", "cache", "cache"]);
  assert.match(results[3].note, /budget exhausted \(3\/3\)/);
  assert.equal(results[3].fetchedAt, results[2].fetchedAt);
  assert.equal(results[3].blocks.length, results[2].blocks.length);
  assert.equal(savedState(ctx.fs).projects.indigo.ledger.count, 3);
});

test("over budget without cache refuses with a clear error and no call", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 1 }) });
  await ctx.service.fetchInsights(ENTRY, QUERY);
  await assert.rejects(ctx.service.fetchInsights(ENTRY, { numOfDays: 3, dimensions: ["OS"] }), (error) => {
    assert.ok(error instanceof BudgetExceededError);
    assert.match(error.message, /no cached data/);
    return true;
  });
  assert.equal(ctx.calls.length, 1);
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY, { allowCache: false }), BudgetExceededError);
  assert.equal(ctx.calls.length, 1);
});

test("the ledger resets on a new UTC day", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 2 }) });
  await ctx.service.fetchInsights(ENTRY, QUERY);
  await ctx.service.fetchInsights(ENTRY, QUERY);
  assert.equal((await ctx.service.fetchInsights(ENTRY, QUERY)).source, "cache");
  assert.equal(ctx.calls.length, 2);
  ctx.clock.set("2026-11-19T00:00:01Z");
  assert.equal((await ctx.service.status(ENTRY)).requestsToday, 0);
  assert.equal((await ctx.service.fetchInsights(ENTRY, QUERY)).source, "live");
  assert.equal(ctx.calls.length, 3);
  assert.deepEqual(savedState(ctx.fs).projects.indigo.ledger, { day: "2026-11-19", count: 1 });
});

test("the ledger day follows UTC even when the local timezone is behind", async () => {
  const ctx = makeContext({ config: makeConfig({ timezone: "America/Sao_Paulo", dailyBudget: 1 }) });
  ctx.clock.set("2026-11-18T23:30:00Z");
  await ctx.service.fetchInsights(ENTRY, QUERY);
  ctx.clock.set("2026-11-19T00:30:00Z");
  assert.equal((await ctx.service.fetchInsights(ENTRY, QUERY)).source, "live");
  assert.equal(ctx.calls.length, 2);
});

test("a 429 from the API exhausts the whole day", async () => {
  const ctx = makeContext({ route: () => new Response("Exceeded daily limit", { status: 429 }) });
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY), /HTTP 429/);
  const status = await ctx.service.status(ENTRY);
  assert.equal(status.requestsToday, 10);
  assert.equal(status.budgetLeft, 0);
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY), BudgetExceededError);
  assert.equal(ctx.calls.length, 1);
});

test("failures are recorded redacted and flag rejected tokens", async () => {
  const ctx = makeContext({ route: () => json({ message: `denied ${TOKEN_A}` }, { status: 401 }) });
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY));
  const status = await ctx.service.status(ENTRY);
  assert.equal(status.tokenRejected, true);
  assert.equal(status.tokenVerified, false);
  assert.doesNotMatch(status.lastError, new RegExp(TOKEN_A));
  assert.doesNotMatch(ctx.fs.files.get("/state/clarity.json"), new RegExp(TOKEN_A));
});

test("an unexpected payload is an error that does not poison the cache", async () => {
  let valid = true;
  const ctx = makeContext({ route: () => (valid ? json(totalsPayload()) : json({ oops: true })) });
  await ctx.service.fetchInsights(ENTRY, QUERY);
  valid = false;
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY), /expected an array/);
  assert.equal((await ctx.service.status(ENTRY)).tokenRejected, false);
});

test("the cache keeps only a bounded number of query signatures", async () => {
  const ctx = makeContext();
  const queries = [
    ...["Browser", "Device", "Country/Region", "OS", "Source", "Medium", "Campaign", "Channel", "URL"].map((dimension) => ({
      numOfDays: 1,
      dimensions: [dimension],
    })),
    { numOfDays: 1, dimensions: ["OS", "Browser"] },
    { numOfDays: 1, dimensions: ["Browser", "OS"] },
    { numOfDays: 2, dimensions: [] },
    { numOfDays: 3, dimensions: [] },
    { numOfDays: 1, dimensions: [] },
  ];
  for (const query of queries) {
    ctx.clock.advanceHours(24);
    await ctx.service.fetchInsights(ENTRY, query);
  }
  const cache = savedState(ctx.fs).projects.indigo.cache;
  assert.equal(Object.keys(cache).length, 12);
  assert.equal(cache["1|Browser"], undefined);
  assert.ok(cache["1|"]);
});

test("history copies are detached from the live state", async () => {
  const ctx = makeContext();
  await ctx.service.collectDaily(ENTRY);
  const copy = await ctx.service.history(ENTRY);
  copy["2026-11-17"].totals.sessions = -1;
  assert.equal((await ctx.service.history(ENTRY))["2026-11-17"].totals.sessions, 1200);
});

test("history is trimmed to 1000 days", async () => {
  const seeded = {};
  const start = Date.parse("2020-01-01T00:00:00Z");
  for (let index = 0; index < 1000; index++) {
    seeded[new Date(start + index * 86400000).toISOString().slice(0, 10)] = { collectedAt: "x", totals: {}, devices: null };
  }
  const fs = makeFs({ "/state/clarity.json": JSON.stringify({ projects: { indigo: { history: seeded } } }) });
  const ctx = makeContext({ fs });
  await ctx.service.collectDaily(ENTRY);
  const history = await ctx.service.history(ENTRY);
  assert.equal(Object.keys(history).length, 1000);
  assert.equal(history["2020-01-01"], undefined);
  assert.ok(history["2026-11-17"]);
});
