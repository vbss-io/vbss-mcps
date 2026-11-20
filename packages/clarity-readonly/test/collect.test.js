import assert from "node:assert/strict";
import test from "node:test";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { devicePayload, json, makeConfig, makeContext, PROJECTS, savedState, TOKEN_A, totalsPayload } from "./helpers.js";

const ENTRY = PROJECTS[0];

test("collects once per local day: totals plus one Device call", async () => {
  const ctx = makeContext();
  const first = await ctx.service.collectDaily(ENTRY);
  assert.deepEqual(first, { status: "collected", day: "2026-11-17", devices: true, note: null });
  assert.equal(ctx.calls.length, 2);
  assert.deepEqual(ctx.calls[0].query, { numOfDays: "1" });
  assert.deepEqual(ctx.calls[1].query, { numOfDays: "1", dimension1: "Device" });
  const again = await ctx.service.collectDaily(ENTRY);
  assert.deepEqual(again, { status: "already_collected", day: "2026-11-18" });
  assert.equal(ctx.calls.length, 2);
  const entry = savedState(ctx.fs).projects.indigo.history["2026-11-17"];
  assert.equal(entry.totals.sessions, 1200);
  assert.deepEqual(entry.devices, { PC: 700, Mobile: 450, Tablet: 50 });
  assert.equal(entry.collectedAt, "2026-11-18T12:00:00.000Z");
});

test("collects again on the next local day, not on the next UTC day", async () => {
  const config = makeConfig({ timezone: "America/Sao_Paulo" });
  const ctx = makeContext({ config });
  ctx.clock.set("2026-11-18T12:00:00Z");
  await ctx.service.collectDaily(ENTRY);
  ctx.clock.set("2026-11-19T01:00:00Z");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "already_collected");
  assert.equal(ctx.calls.length, 2);
  ctx.clock.set("2026-11-19T04:00:00Z");
  const next = await ctx.service.collectDaily(ENTRY);
  assert.equal(next.status, "collected");
  assert.equal(next.day, "2026-11-18");
  assert.equal(ctx.calls.length, 4);
  assert.deepEqual(Object.keys(savedState(ctx.fs).projects.indigo.history), ["2026-11-17", "2026-11-18"]);
});

test("concurrent collections never double-spend", async () => {
  const ctx = makeContext();
  await Promise.all([ctx.service.collectDaily(ENTRY), ctx.service.collectDaily(ENTRY), ctx.service.collectDaily(ENTRY)]);
  assert.equal(ctx.calls.length, 2);
});

test("budget exhausted before collection makes no call and stores nothing", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 1 }) });
  await ctx.service.fetchInsights(ENTRY, { numOfDays: 1, dimensions: [] });
  const result = await ctx.service.collectDaily(ENTRY);
  assert.deepEqual(result, { status: "budget_exhausted" });
  assert.equal(ctx.calls.length, 1);
  assert.equal(Object.keys(await ctx.service.history(ENTRY)).length, 0);
  assert.equal((await ctx.service.status(ENTRY)).lastCollectedDay, null);
});

test("budget left for only one call stores totals without devices", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 1 }) });
  const result = await ctx.service.collectDaily(ENTRY);
  assert.equal(result.status, "collected");
  assert.equal(result.devices, false);
  assert.match(result.note, /device breakdown unavailable.*budget exhausted/);
  assert.equal(ctx.calls.length, 1);
  assert.equal((await ctx.service.history(ENTRY))["2026-11-17"].devices, null);
});

test("a failed collection backs off for 3 hours and at most 2 failures per local day", async () => {
  const ctx = makeContext({ route: () => json({ message: "nope" }, { status: 500 }) });
  const first = await ctx.service.collectDaily(ENTRY);
  assert.equal(first.status, "failed");
  assert.match(first.error, /HTTP 500: nope/);
  assert.equal(ctx.calls.length, 1);
  const waiting = await ctx.service.collectDaily(ENTRY);
  assert.equal(waiting.status, "backoff");
  assert.match(waiting.reason, /next try after 2026-11-18T15:00:00.000Z/);
  ctx.clock.advanceHours(2.9);
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "backoff");
  assert.equal(ctx.calls.length, 1);
  ctx.clock.advanceHours(0.2);
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "failed");
  assert.equal(ctx.calls.length, 2);
  ctx.clock.advanceHours(3.1);
  const capped = await ctx.service.collectDaily(ENTRY);
  assert.equal(capped.status, "backoff");
  assert.match(capped.reason, /2 failed collection attempts today/);
  assert.equal(ctx.calls.length, 2);
  assert.deepEqual(savedState(ctx.fs).projects.indigo.failures, { day: "2026-11-18", count: 2, lastAt: "2026-11-18T15:06:00.000Z" });
  ctx.clock.set("2026-11-19T00:30:00Z");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "failed");
  assert.equal(ctx.calls.length, 3);
  assert.equal(savedState(ctx.fs).projects.indigo.failures.count, 1);
});

test("auth and network failures also trigger the backoff, and a success clears it", async () => {
  let mode = "401";
  const ctx = makeContext({
    route: (call) => {
      if (mode === "401") return json({ message: "denied" }, { status: 401 });
      if (mode === "network") throw new Error("socket hang up");
      return call.query.dimension1 === "Device" ? json(devicePayload()) : json(totalsPayload());
    },
  });
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "failed");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "backoff");
  mode = "network";
  ctx.clock.advanceHours(3.01);
  const network = await ctx.service.collectDaily(ENTRY);
  assert.equal(network.status, "failed");
  assert.match(network.error, /socket hang up/);
  mode = "ok";
  ctx.clock.set("2026-11-19T12:00:00Z");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "collected");
  assert.equal(savedState(ctx.fs).projects.indigo.failures, null);
});

test("while backing off, source tools answer from the stored history and say why", async () => {
  const ctx = makeContext({ route: () => json({ message: "nope" }, { status: 500 }) });
  await ctx.service.collectDaily(ENTRY);
  const health = await collectSourceHealth(ctx, ctx.clock.now());
  assert.equal(health.ok, false);
  assert.match(health.problems[0], /indigo\/alpha: collection is failing, last failed attempt at/);
  assert.equal(health.details["project.indigo.collection"], "backoff");
  assert.match(health.details["project.indigo.lastError"], /HTTP 500/);
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-18" }, ctx.clock.now());
  assert.ok(snapshot.notes.some((note) => /collection is failing/.test(note)));
  assert.equal(ctx.calls.length, 2);
});

test("budget exhaustion is not counted as a failed collection", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 1 }) });
  await ctx.service.fetchInsights(ENTRY, { numOfDays: 1, dimensions: [] });
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "budget_exhausted");
  assert.equal(savedState(ctx.fs).projects.indigo.failures, null);
});

test("a failing device call keeps the totals entry", async () => {
  const ctx = makeContext({
    route: (call) => (call.query.dimension1 === "Device" ? json({ message: `x ${TOKEN_A}` }, { status: 500 }) : json(totalsPayload())),
  });
  const result = await ctx.service.collectDaily(ENTRY);
  assert.equal(result.status, "collected");
  assert.equal(result.devices, false);
  assert.doesNotMatch(result.note, new RegExp(TOKEN_A));
  assert.equal((await ctx.service.history(ENTRY))["2026-11-17"].totals.sessions, 1200);
});

test("collection never serves cache as a new day's history", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 2 }) });
  await ctx.service.collectDaily(ENTRY);
  ctx.clock.set("2026-11-18T20:00:00Z");
  await ctx.service.fetchInsights(ENTRY, { numOfDays: 1, dimensions: [] });
  ctx.clock.set("2026-11-18T23:00:00Z");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "already_collected");
  assert.equal(ctx.calls.length, 2);
});
