import assert from "node:assert/strict";
import test from "node:test";
import { CLAIM_TTL_MS } from "../src/insights.js";
import { collectSourceHealth } from "../src/source.js";
import { json, makeClock, makeConfig, makeContext, makeFs, PROJECTS, savedState, STATE_FILE } from "./helpers.js";

const ENTRY = PROJECTS[0];
const UNCACHED = { numOfDays: 2, dimensions: [] };
const NO_CACHE = { allowCache: false };

function twoProcesses(options = {}) {
  const fs = options.fs ?? makeFs();
  const clock = options.clock ?? makeClock();
  const a = makeContext({ fs, clock, pid: 111, ...options });
  const b = makeContext({ fs, clock, pid: 222, ...options });
  return { fs, clock, a, b };
}

test("verifier scenario: B collects, A with stale memory keeps calling, total requests stay within budget", async () => {
  const { fs, a, b } = twoProcesses();
  await a.service.status(ENTRY);
  await b.service.collectDaily(ENTRY);
  assert.equal(b.calls.length, 2);
  const results = [];
  for (let index = 0; index < 5; index++) {
    results.push(await a.service.fetchInsights(ENTRY, UNCACHED, NO_CACHE).then(() => "ok", () => "refused"));
  }
  assert.equal(a.calls.length, 4);
  assert.deepEqual(results, ["ok", "ok", "ok", "ok", "refused"]);
  assert.equal(a.calls.length + b.calls.length, 6);
  const state = savedState(fs).projects.indigo;
  assert.equal(state.ledger.count, 6);
  assert.equal(state.history["2026-11-17"].totals.sessions, 1200);
  assert.equal(state.lastCollectedDay, "2026-11-18");
  assert.equal((await a.service.collectDaily(ENTRY)).status, "already_collected");
  assert.equal((await a.service.history(ENTRY))["2026-11-17"].totals.sessions, 1200);
});

test("concurrent callers in two processes never exceed the budget", async () => {
  const { fs, a, b } = twoProcesses();
  const attempts = [];
  for (let index = 0; index < 8; index++) {
    attempts.push(a.service.fetchInsights(ENTRY, UNCACHED, NO_CACHE).then(() => "ok", () => "refused"));
    attempts.push(b.service.fetchInsights(ENTRY, UNCACHED, NO_CACHE).then(() => "ok", () => "refused"));
  }
  const outcomes = await Promise.all(attempts);
  assert.equal(outcomes.filter((outcome) => outcome === "ok").length, 6);
  assert.equal(a.calls.length + b.calls.length, 6);
  assert.equal(savedState(fs).projects.indigo.ledger.count, 6);
  assert.equal(fs.files.has(`${STATE_FILE}.lock`), false);
});

test("two processes collecting at the same time collect once", async () => {
  const { fs, a, b } = twoProcesses();
  const [first, second] = await Promise.all([a.service.collectDaily(ENTRY), b.service.collectDaily(ENTRY)]);
  assert.equal(a.calls.length + b.calls.length, 2);
  const statuses = [first.status, second.status];
  assert.equal(statuses.filter((status) => status === "collected").length, 1);
  assert.ok(statuses.every((status) => ["collected", "in_progress", "already_collected"].includes(status)));
  assert.equal(savedState(fs).projects.indigo.collection, null);
  assert.equal((await a.service.collectDaily(ENTRY)).status, "already_collected");
  assert.equal((await b.service.collectDaily(ENTRY)).status, "already_collected");
  assert.equal(a.calls.length + b.calls.length, 2);
});

test("history written by another process is merged, never replaced", async () => {
  const { fs, clock, a, b } = twoProcesses();
  await a.service.collectDaily(ENTRY);
  clock.set("2026-11-19T12:00:00Z");
  await b.service.collectDaily(ENTRY);
  clock.set("2026-11-20T12:00:00Z");
  await a.service.collectDaily(ENTRY);
  assert.deepEqual(Object.keys(savedState(fs).projects.indigo.history), ["2026-11-17", "2026-11-18", "2026-11-19"]);
});

test("a live collection claim blocks others, an expired one is taken over, and a failure releases it", async () => {
  const claimed = (startedAt) =>
    makeFs({ [STATE_FILE]: JSON.stringify({ projects: { indigo: { collection: { day: "2026-11-18", startedAt } } } }) });
  const live = makeContext({ fs: claimed("2026-11-18T11:58:00.000Z") });
  assert.deepEqual(await live.service.collectDaily(ENTRY), { status: "in_progress", day: "2026-11-18" });
  assert.equal(live.calls.length, 0);
  const health = await collectSourceHealth({ service: live.service, config: live.config }, live.clock.now());
  assert.equal(health.details["project.indigo.collection"], "in_progress");
  assert.equal(health.problems.length, 0);

  const expired = new Date(Date.parse("2026-11-18T12:00:00Z") - CLAIM_TTL_MS - 1000).toISOString();
  const takeover = makeContext({ fs: claimed(expired) });
  assert.equal((await takeover.service.collectDaily(ENTRY)).status, "collected");

  const yesterday = makeContext({
    fs: makeFs({ [STATE_FILE]: JSON.stringify({ projects: { indigo: { collection: { day: "2026-11-17", startedAt: "2026-11-18T11:59:00.000Z" } } } }) }),
  });
  assert.equal((await yesterday.service.collectDaily(ENTRY)).status, "collected");

  const failing = makeContext({ route: () => json({ message: "down" }, { status: 500 }) });
  assert.equal((await failing.service.collectDaily(ENTRY)).status, "failed");
  assert.equal(savedState(failing.fs).projects.indigo.collection, null);
});

test("budget exhaustion releases the collection claim", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 1 }) });
  await ctx.service.fetchInsights(ENTRY, UNCACHED, NO_CACHE);
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "budget_exhausted");
  assert.equal(savedState(ctx.fs).projects.indigo.collection, null);
});

test("a state lock that cannot be obtained makes the operation fail instead of hanging", async () => {
  const fs = makeFs({ [`${STATE_FILE}.lock`]: JSON.stringify({ pid: 9, at: "2026-11-18T12:00:00.000Z", token: "other" }) });
  const ctx = makeContext({ fs });
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "failed");
  await assert.rejects(ctx.service.fetchInsights(ENTRY, UNCACHED, NO_CACHE), /timed out waiting for the state lock/);
  assert.equal(ctx.calls.length, 0);
});

test("a failure writing the collected entry is reported and the claim is released", async () => {
  const ctx = makeContext();
  const realUpdate = ctx.store.update;
  let updates = 0;
  ctx.store.update = (task) => {
    updates += 1;
    if (updates === 6) return Promise.reject(new Error("disk gone"));
    return realUpdate(task);
  };
  const result = await ctx.service.collectDaily(ENTRY);
  assert.equal(result.status, "failed");
  assert.match(result.error, /disk gone/);
  assert.equal(savedState(ctx.fs).projects.indigo.collection, null);
  assert.equal(savedState(ctx.fs).projects.indigo.lastCollectedDay, null);
});

test("a claim that cannot be recorded is a failed collection", async () => {
  const ctx = makeContext({ fs: makeFs({ [STATE_FILE]: "garbage" }) });
  const result = await ctx.service.collectDaily(ENTRY);
  assert.equal(result.status, "failed");
  assert.match(result.error, /not valid JSON/);
});
