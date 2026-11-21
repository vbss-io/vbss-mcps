import assert from "node:assert/strict";
import test from "node:test";
import { BudgetExceededError } from "../src/insights.js";
import { json, ledgerCount, makeConfig, makeContext, makeFs, PROJECTS, readJsonFile, TOKEN_A, totalsPayload } from "./helpers.js";

const ENTRY = PROJECTS[0];
const OTHER = PROJECTS[1];
const QUERY = { numOfDays: 1, dimensions: [] };

test("each request reserves a slot per project before the call", async () => {
  const ctx = makeContext();
  await ctx.service.fetchInsights(ENTRY, QUERY);
  await ctx.service.fetchInsights(ENTRY, QUERY);
  await ctx.service.fetchInsights(OTHER, QUERY);
  assert.equal(ledgerCount(ctx.fs, "2026-11-18", "indigo"), 2);
  assert.equal(ledgerCount(ctx.fs, "2026-11-18", "ridge-line"), 1);
});

test("the slot exists before the network call is made", async () => {
  const fs = makeFs();
  let slotsAtCallTime = null;
  const ctx = makeContext({
    fs,
    route: () => {
      slotsAtCallTime = ledgerCount(fs, "2026-11-18", "indigo");
      return json(totalsPayload());
    },
  });
  await ctx.service.fetchInsights(ENTRY, QUERY);
  assert.equal(slotsAtCallTime, 1);
});

test("live queries never use more than budget minus 2 and are then served from cache", async () => {
  const ctx = makeContext();
  const results = [];
  for (let index = 0; index < 6; index++) results.push(await ctx.service.fetchInsights(ENTRY, QUERY));
  assert.equal(ctx.calls.length, 4);
  assert.deepEqual(results.map((result) => result.source), ["live", "live", "live", "live", "cache", "cache"]);
  assert.match(results[4].note, /budget exhausted \(4\/6, live queries may use 4\)/);
  assert.equal(results[4].fetchedAt, results[3].fetchedAt);
  assert.equal(results[4].blocks.length, results[3].blocks.length);
  assert.equal(ledgerCount(ctx.fs, "2026-11-18", "indigo"), 4);
});

test("with a budget of 2 or less live queries only come from the cache", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 2 }) });
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY), /live queries may use 0/);
  assert.equal(ctx.calls.length, 0);
  assert.equal(ledgerCount(ctx.fs, "2026-11-18", "indigo"), 0);
});
test("over budget without cache refuses with a clear error and no call", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 3 }) });
  await ctx.service.fetchInsights(ENTRY, QUERY);
  await assert.rejects(ctx.service.fetchInsights(ENTRY, { numOfDays: 3, dimensions: ["OS"] }), (error) => {
    assert.ok(error instanceof BudgetExceededError);
    assert.match(error.message, /no cached data/);
    assert.match(error.message, /\(1\/3, live queries may use 1\)/);
    return true;
  });
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY, { allowCache: false }), BudgetExceededError);
  assert.equal(ctx.calls.length, 1);
});
test("the budget resets on a new UTC day", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 3 }) });
  await ctx.service.fetchInsights(ENTRY, QUERY);
  assert.equal((await ctx.service.fetchInsights(ENTRY, QUERY)).source, "cache");
  ctx.clock.set("2026-11-19T00:00:01Z");
  assert.equal((await ctx.service.status(ENTRY)).requestsToday, 0);
  assert.equal((await ctx.service.fetchInsights(ENTRY, QUERY)).source, "live");
  assert.equal(ctx.calls.length, 2);
  assert.equal(ledgerCount(ctx.fs, "2026-11-19", "indigo"), 1);
});
test("the budget day follows UTC even when the local timezone is behind", async () => {
  const ctx = makeContext({ config: makeConfig({ timezone: "America/Sao_Paulo", dailyBudget: 3 }) });
  ctx.clock.set("2026-11-18T23:30:00Z");
  await ctx.service.fetchInsights(ENTRY, QUERY);
  ctx.clock.set("2026-11-19T00:30:00Z");
  assert.equal((await ctx.service.fetchInsights(ENTRY, QUERY)).source, "live");
  assert.equal(ctx.calls.length, 2);
});

test("a 429 from the API exhausts the whole day without counting the markers as requests", async () => {
  const ctx = makeContext({ route: () => new Response("Exceeded daily limit", { status: 429 }) });
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY), /^ClarityApiError: rate limited$/);
  const status = await ctx.service.status(ENTRY);
  assert.equal(status.requestsToday, 1);
  assert.equal(status.budgetLeft, 0);
  assert.equal(ledgerCount(ctx.fs, "2026-11-18", "indigo"), 10);
  assert.deepEqual(readJsonFile(ctx.fs, "ledger/2026-11-18/indigo/slot-9"), { purpose: "exhausted" });
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY), BudgetExceededError);
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "budget_exhausted");
  assert.equal(ctx.calls.length, 1);
});
test("failures are recorded redacted and flag rejected tokens", async () => {
  const ctx = makeContext({ route: () => json({ message: `denied ${TOKEN_A}` }, { status: 401 }) });
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY));
  const status = await ctx.service.status(ENTRY);
  assert.equal(status.tokenRejected, true);
  assert.equal(status.tokenVerified, false);
  assert.doesNotMatch(status.lastError, new RegExp(TOKEN_A));
  assert.ok([...ctx.fs.files.values()].every((content) => !content.includes(TOKEN_A)));
});

test("an unexpected payload is an error that does not poison the cache", async () => {
  let valid = true;
  const ctx = makeContext({ route: () => (valid ? json(totalsPayload()) : json({ oops: true })) });
  const first = await ctx.service.fetchInsights(ENTRY, QUERY);
  valid = false;
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY), /^ClarityApiError: unrecognized response shape \(live insights\)$/);
  assert.equal((await ctx.service.status(ENTRY)).tokenRejected, false);
  const cached = await ctx.state.readCache("indigo", "1|");
  assert.equal(cached.fetchedAt, first.fetchedAt);
});

test("a failure persisting cache or attempt data never discards the live answer", async () => {
  const ctx = makeContext();
  ctx.fs.rename = async () => {
    throw Object.assign(new Error("disk"), { code: "ENOSPC" });
  };
  const result = await ctx.service.fetchInsights(ENTRY, QUERY);
  assert.equal(result.source, "live");
  assert.equal(ctx.calls.length, 1);
  const failing = makeContext({ route: () => json({ message: "x" }, { status: 500 }) });
  failing.fs.rename = ctx.fs.rename;
  await assert.rejects(failing.service.fetchInsights(ENTRY, QUERY), /clarity error 500/);
});

test("a reservation that cannot be written means no API call", async () => {
  const ctx = makeContext();
  ctx.fs.open = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  await assert.rejects(ctx.service.fetchInsights(ENTRY, QUERY), /internal error \(EACCES\)/);
  assert.equal(ctx.calls.length, 0);
});

test("status reads the files: history, attempt and budget", async () => {
  const ctx = makeContext();
  await ctx.service.collectDaily(ENTRY);
  const status = await ctx.service.status(ENTRY);
  assert.equal(status.requestsToday, 2);
  assert.equal(status.budgetLeft, 4);
  assert.equal(status.historyDays, 1);
  assert.equal(status.firstHistoryDay, "2026-11-17");
  assert.equal(status.lastCollectedDay, "2026-11-18");
  assert.equal(status.latestCollectedAt, "2026-11-18T12:00:00.000Z");
  assert.equal(status.tokenVerified, true);
  assert.equal(readJsonFile(ctx.fs, "attempt/indigo.json").ok, true);
  const blank = await makeContext().service.status(ENTRY);
  assert.equal(blank.lastCollectedDay, null);
  assert.equal(blank.latestCollectedAt, null);
  assert.equal(blank.lastHistoryDay, null);
});
