import assert from "node:assert/strict";
import test from "node:test";
import { historyDaysOf, ledgerCount, makeClock, makeContext, makeFs, PROJECTS } from "./helpers.js";

const ENTRY = PROJECTS[0];
const UNCACHED = { numOfDays: 2, dimensions: [] };
const NO_CACHE = { allowCache: false };

function twoProcesses() {
  const fs = makeFs();
  const clock = makeClock();
  return { fs, clock, a: makeContext({ fs, clock, pid: 111 }), b: makeContext({ fs, clock, pid: 222 }) };
}

test("B collects, A keeps calling with no shared memory, total requests stay within budget", async () => {
  const { fs, a, b } = twoProcesses();
  await a.service.status(ENTRY);
  await b.service.collectDaily(ENTRY);
  assert.equal(b.calls.length, 2);
  const results = [];
  for (let index = 0; index < 5; index++) {
    results.push(await a.service.fetchInsights(ENTRY, UNCACHED, NO_CACHE).then(() => "ok", () => "refused"));
  }
  assert.deepEqual(results, ["ok", "ok", "ok", "ok", "refused"]);
  assert.equal(a.calls.length + b.calls.length, 6);
  assert.equal(ledgerCount(fs, "2026-11-18", "indigo"), 6);
  assert.deepEqual(historyDaysOf(fs, "indigo"), ["2026-11-17"]);
  assert.equal((await a.service.collectDaily(ENTRY)).status, "already_collected");
  assert.equal((await a.service.history(ENTRY, { from: "2026-11-01", to: "2026-11-30" })).entries["2026-11-17"].totals.sessions, 1200);
});

test("concurrent callers in two processes never exceed the budget", async () => {
  const { fs, a, b } = twoProcesses();
  const attempts = [];
  for (let index = 0; index < 8; index++) {
    attempts.push(a.service.fetchInsights(ENTRY, UNCACHED, NO_CACHE).then(() => "ok", () => "refused"));
    attempts.push(b.service.fetchInsights(ENTRY, UNCACHED, NO_CACHE).then(() => "ok", () => "refused"));
  }
  const outcomes = await Promise.all(attempts);
  assert.equal(outcomes.filter((outcome) => outcome === "ok").length, 4);
  assert.equal(a.calls.length + b.calls.length, 4);
  assert.equal(ledgerCount(fs, "2026-11-18", "indigo"), 4);
  const collected = await Promise.all([a.service.collectDaily(ENTRY), b.service.collectDaily(ENTRY)]);
  assert.equal(collected.filter((result) => result.status === "collected").length, 1);
  assert.equal(a.calls.length + b.calls.length, 6);
});

test("two processes collecting at the same time collect once", async () => {
  const { a, b } = twoProcesses();
  const [first, second] = await Promise.all([a.service.collectDaily(ENTRY), b.service.collectDaily(ENTRY)]);
  assert.equal(a.calls.length + b.calls.length, 2);
  const statuses = [first.status, second.status];
  assert.equal(statuses.filter((status) => status === "collected").length, 1);
  assert.ok(statuses.every((status) => ["collected", "in_progress", "already_collected"].includes(status)));
  assert.equal((await a.service.collectDaily(ENTRY)).status, "already_collected");
  assert.equal((await b.service.collectDaily(ENTRY)).status, "already_collected");
  assert.equal(a.calls.length + b.calls.length, 2);
});

test("history written by different processes on different days is all kept", async () => {
  const { fs, clock, a, b } = twoProcesses();
  await a.service.collectDaily(ENTRY);
  clock.set("2026-11-19T12:00:00Z");
  await b.service.collectDaily(ENTRY);
  clock.set("2026-11-20T12:00:00Z");
  await a.service.collectDaily(ENTRY);
  assert.deepEqual(historyDaysOf(fs, "indigo"), ["2026-11-17", "2026-11-18", "2026-11-19"]);
});

test("a process sees the budget used by another and still makes its own live call", async () => {
  const { a, b } = twoProcesses();
  await b.service.fetchInsights(ENTRY, UNCACHED);
  assert.equal((await a.service.status(ENTRY)).requestsToday, 1);
  const cached = await a.service.fetchInsights(ENTRY, UNCACHED);
  assert.equal(cached.source, "live");
  assert.equal(a.calls.length, 1);
});
