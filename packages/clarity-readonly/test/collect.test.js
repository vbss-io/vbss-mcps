import assert from "node:assert/strict";
import test from "node:test";
import { CLAIM_TTL_MS } from "../src/insights.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import {
  devicePayload,
  filesUnder,
  historyDaysOf,
  json,
  ledgerCount,
  makeConfig,
  makeContext,
  makeFs,
  PROJECTS,
  readJsonFile,
  seedClaim,
  seedFailure,
  seedHistory,
  seedSlots,
  TOKEN_A,
  totalsPayload,
} from "./helpers.js";

const ENTRY = PROJECTS[0];
const NAMES = (fs, folder) => filesUnder(fs, `${folder}/indigo/`).map((name) => name.split("/").pop());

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
  const entry = readJsonFile(ctx.fs, "history/indigo/2026-11-17.json");
  assert.equal(entry.totals.sessions, 1200);
  assert.deepEqual(entry.devices, { PC: 700, Mobile: 450, Tablet: 50 });
  assert.equal(entry.collectedAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual(NAMES(ctx.fs, "claims"), ["2026-11-18"]);
});

test("collects again on the next local day, not on the next UTC day", async () => {
  const ctx = makeContext({ config: makeConfig({ timezone: "America/Sao_Paulo" }) });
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
  assert.deepEqual(historyDaysOf(ctx.fs, "indigo"), ["2026-11-17", "2026-11-18"]);
});

test("concurrent collections in one process make only one set of calls", async () => {
  const ctx = makeContext();
  const results = await Promise.all([ctx.service.collectDaily(ENTRY), ctx.service.collectDaily(ENTRY), ctx.service.collectDaily(ENTRY)]);
  assert.equal(ctx.calls.length, 2);
  assert.equal(results.filter((result) => result.status === "collected").length, 1);
  assert.deepEqual(NAMES(ctx.fs, "claims"), ["2026-11-18"]);
});

test("budget exhausted before collection makes no call, takes no claim and stores nothing", async () => {
  const fs = makeFs();
  seedSlots(fs, "2026-11-18", "indigo", 6);
  const ctx = makeContext({ fs });
  const result = await ctx.service.collectDaily(ENTRY);
  assert.deepEqual(result, { status: "budget_exhausted" });
  assert.equal(ctx.calls.length, 0);
  assert.deepEqual(historyDaysOf(ctx.fs, "indigo"), []);
  assert.deepEqual(NAMES(ctx.fs, "claims"), []);
  assert.deepEqual(NAMES(ctx.fs, "failures"), []);
});

test("live calls exhausting their share never prevent the next collection", async () => {
  const ctx = makeContext();
  const outcomes = [];
  for (let index = 0; index < 8; index++) {
    outcomes.push(await ctx.service.fetchInsights(ENTRY, { numOfDays: 2, dimensions: [] }, { allowCache: false }).then(() => "ok", () => "refused"));
  }
  assert.equal(outcomes.filter((outcome) => outcome === "ok").length, 4);
  const collected = await ctx.service.collectDaily(ENTRY);
  assert.equal(collected.status, "collected");
  assert.equal(collected.devices, true);
  assert.equal(ctx.calls.length, 6);
  assert.equal(ledgerCount(ctx.fs, "2026-11-18", "indigo"), 6);
});

test("a reservation that fails for filesystem reasons is reported but is not a collection failure", async () => {
  const ctx = makeContext();
  const realOpen = ctx.fs.open;
  ctx.fs.open = async (file, flag) => {
    if (file.includes("/ledger/")) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return realOpen(file, flag);
  };
  const result = await ctx.service.collectDaily(ENTRY);
  assert.equal(result.status, "failed");
  assert.equal(result.error, "cannot reserve a request slot: internal error (EPERM)");
  assert.equal(ctx.calls.length, 0);
  assert.deepEqual(NAMES(ctx.fs, "failures"), []);
  assert.deepEqual(NAMES(ctx.fs, "claims"), []);
  ctx.fs.open = realOpen;
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "collected");
});
test("a budget taken by others between the check and the call releases the claim", async () => {
  const fs = makeFs();
  const ctx = makeContext({ fs, config: makeConfig({ dailyBudget: 2 }) });
  seedSlots(fs, "2026-11-18", "indigo", 1);
  const realLeft = ctx.state.slotsLeft;
  ctx.state.slotsLeft = async (key) => {
    const left = await realLeft(key);
    seedSlots(fs, "2026-11-18", "indigo", 2);
    return left;
  };
  const result = await ctx.service.collectDaily(ENTRY);
  assert.equal(result.status, "budget_exhausted");
  assert.deepEqual(NAMES(fs, "claims"), []);
  assert.equal(ctx.calls.length, 0);
});

test("budget left for only one call stores totals without devices", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 1 }) });
  const result = await ctx.service.collectDaily(ENTRY);
  assert.equal(result.status, "collected");
  assert.equal(result.devices, false);
  assert.match(result.note, /device breakdown unavailable.*budget exhausted/);
  assert.equal(ctx.calls.length, 1);
  assert.equal(readJsonFile(ctx.fs, "history/indigo/2026-11-17.json").devices, null);
});

test("a failed collection backs off for 3 hours, retries once through the retry claim and stops after 2 failures", async () => {
  const ctx = makeContext({ route: () => json({ message: "nope" }, { status: 500 }) });
  const first = await ctx.service.collectDaily(ENTRY);
  assert.equal(first.status, "failed");
  assert.match(first.error, /^clarity error 500$/);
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
  assert.deepEqual(NAMES(ctx.fs, "claims"), ["2026-11-18", "2026-11-18.retry"]);
  ctx.clock.advanceHours(3.1);
  const capped = await ctx.service.collectDaily(ENTRY);
  assert.equal(capped.status, "backoff");
  assert.match(capped.reason, /2 failed collection attempts today/);
  assert.equal(ctx.calls.length, 2);
  assert.deepEqual(NAMES(ctx.fs, "failures"), ["2026-11-18-1", "2026-11-18-2"]);
  ctx.clock.set("2026-11-19T00:30:00Z");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "failed");
  assert.equal(ctx.calls.length, 3);
  ctx.clock.set("2026-11-19T01:00:00Z");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "backoff");
  assert.equal(ctx.calls.length, 3);
});

test("auth and network failures also back off, and a later success collects", async () => {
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
  assert.equal(network.error, "network error");
  mode = "ok";
  ctx.clock.set("2026-11-19T12:00:00Z");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "collected");
});

test("the 3 hour backoff also spans midnight", async () => {
  const fs = makeFs();
  seedFailure(fs, "indigo", "2026-11-17-1", "2026-11-17T23:30:00.000Z");
  const ctx = makeContext({ fs });
  ctx.clock.set("2026-11-18T01:00:00Z");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "backoff");
  ctx.clock.set("2026-11-18T03:00:00Z");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "collected");
});

test("a failing device call keeps the totals entry", async () => {
  const ctx = makeContext({
    route: (call) => (call.query.dimension1 === "Device" ? json({ message: `x ${TOKEN_A}` }, { status: 500 }) : json(totalsPayload())),
  });
  const result = await ctx.service.collectDaily(ENTRY);
  assert.equal(result.status, "collected");
  assert.equal(result.devices, false);
  assert.doesNotMatch(result.note, new RegExp(TOKEN_A));
  assert.equal(readJsonFile(ctx.fs, "history/indigo/2026-11-17.json").totals.sessions, 1200);
  assert.deepEqual(NAMES(ctx.fs, "failures"), []);
});

test("collection never serves cache as a new day's history", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 2 }) });
  await ctx.service.collectDaily(ENTRY);
  ctx.clock.set("2026-11-18T23:00:00Z");
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "already_collected");
  assert.equal(ctx.calls.length, 2);
  ctx.clock.set("2026-11-19T12:00:00Z");
  const next = await ctx.service.collectDaily(ENTRY);
  assert.equal(next.status, "collected");
  assert.equal(next.devices, true);
});

test("a claim held by a live collector means in progress, with no calls", async () => {
  const fs = makeFs();
  seedClaim(fs, "indigo", "2026-11-18", "2026-11-18T11:55:00.000Z");
  const ctx = makeContext({ fs });
  assert.deepEqual(await ctx.service.collectDaily(ENTRY), { status: "in_progress", day: "2026-11-18" });
  assert.equal(ctx.calls.length, 0);
  const health = await collectSourceHealth({ service: ctx.service, config: ctx.config }, ctx.clock.now());
  assert.equal(health.details["project.indigo.collection"], "in_progress");
  assert.equal(health.problems.length, 0);
});

test("a dead claim older than 10 minutes allows exactly one retry through the retry claim", async () => {
  const fs = makeFs();
  const dead = new Date(Date.parse("2026-11-18T12:00:00Z") - CLAIM_TTL_MS - 1000).toISOString();
  seedClaim(fs, "indigo", "2026-11-18", dead);
  const ctx = makeContext({ fs });
  const retried = await ctx.service.collectDaily(ENTRY);
  assert.equal(retried.status, "collected");
  assert.equal(ctx.calls.length, 2);
  assert.deepEqual(NAMES(fs, "claims"), ["2026-11-18", "2026-11-18.retry"]);

  const second = makeFs();
  seedClaim(second, "indigo", "2026-11-18", dead);
  seedClaim(second, "indigo", "2026-11-18.retry", dead);
  const stuck = makeContext({ fs: second });
  const result = await stuck.service.collectDaily(ENTRY);
  assert.equal(result.status, "backoff");
  assert.match(result.reason, /abandoned twice/);
  assert.equal(stuck.calls.length, 0);

  const running = makeFs();
  seedClaim(running, "indigo", "2026-11-18", dead);
  seedClaim(running, "indigo", "2026-11-18.retry", "2026-11-18T11:58:00.000Z");
  const waiting = makeContext({ fs: running });
  assert.equal((await waiting.service.collectDaily(ENTRY)).status, "in_progress");
});

test("a claim whose collector finished is already collected, even when it looks old", async () => {
  const fs = makeFs();
  seedClaim(fs, "indigo", "2026-11-18", "2026-11-18T00:01:00.000Z");
  seedHistory(fs, "indigo", "2026-11-17", { collectedAt: "2026-11-18T00:02:00.000Z", totals: { sessions: 3 }, devices: null });
  const ctx = makeContext({ fs });
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "already_collected");
  assert.equal(ctx.calls.length, 0);
});

test("losing the claim race to a collector that finishes meanwhile is reported as already collected", async () => {
  const fs = makeFs();
  const ctx = makeContext({ fs });
  const realTry = ctx.state.tryClaim;
  ctx.state.tryClaim = async (key, name) => {
    seedClaim(fs, key, name, "2026-11-18T11:59:00.000Z");
    seedHistory(fs, key, "2026-11-17", { collectedAt: "2026-11-18T11:59:30.000Z", totals: {}, devices: null });
    return realTry(key, name);
  };
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "already_collected");

  const retryFs = makeFs();
  const dead = "2026-11-18T10:00:00.000Z";
  seedClaim(retryFs, "indigo", "2026-11-18", dead);
  const retryCtx = makeContext({ fs: retryFs });
  const realRetry = retryCtx.state.tryClaim;
  retryCtx.state.tryClaim = async (key, name) => {
    if (name.endsWith(".retry")) {
      seedClaim(retryFs, key, name, "2026-11-18T11:59:00.000Z");
      seedHistory(retryFs, key, "2026-11-17", { collectedAt: "2026-11-18T11:59:30.000Z", totals: {}, devices: null });
    }
    return realRetry(key, name);
  };
  assert.equal((await retryCtx.service.collectDaily(ENTRY)).status, "already_collected");
});

test("a claim that vanishes while checking counts as in progress", async () => {
  const fs = makeFs();
  seedClaim(fs, "indigo", "2026-11-18", "2026-11-18T08:00:00.000Z");
  const ctx = makeContext({ fs });
  const realInfo = ctx.state.claimInfo;
  let calls = 0;
  ctx.state.claimInfo = async (key, name) => {
    calls += 1;
    return calls === 1 ? realInfo(key, name) : null;
  };
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "in_progress");
});

test("a failure writing the history entry is reported as a failed collection", async () => {
  const ctx = makeContext();
  ctx.state.writeHistory = async () => {
    throw Object.assign(new Error("disk gone"), { code: "ENOSPC" });
  };
  const result = await ctx.service.collectDaily(ENTRY);
  assert.equal(result.status, "failed");
  assert.equal(result.error, "internal error (ENOSPC)");
  assert.deepEqual(NAMES(ctx.fs, "failures"), ["2026-11-18-1"]);
});

test("a state directory that cannot be used is a failed collection without calls", async () => {
  const ctx = makeContext({ fs: makeFs({}, { dirs: ["/"] }) });
  const result = await ctx.service.collectDaily(ENTRY);
  assert.equal(result.status, "failed");
  assert.match(result.error, /does not exist either/);
  assert.equal(ctx.calls.length, 0);
});

test("a failed prune never breaks a successful collection", async () => {
  const ctx = makeContext();
  ctx.state.prune = async () => {
    throw new Error("prune broke");
  };
  assert.equal((await ctx.service.collectDaily(ENTRY)).status, "collected");
});

test("while backing off, source tools answer from the stored history and say why", async () => {
  const ctx = makeContext({ route: () => json({ message: "nope" }, { status: 500 }) });
  await ctx.service.collectDaily(ENTRY);
  const health = await collectSourceHealth(ctx, ctx.clock.now());
  assert.equal(health.ok, false);
  assert.match(health.problems[0], /indigo\/alpha: collection is failing, last failed attempt at/);
  assert.equal(health.details["project.indigo.collection"], "backoff");
  assert.match(health.details["project.indigo.lastError"], /^clarity error 500$/);
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-18" }, ctx.clock.now());
  assert.ok(snapshot.notes.some((note) => /collection is failing/.test(note)));
  assert.equal(ctx.calls.length, 2);
});

test("old claims and failures are pruned after a collection", async () => {
  const fs = makeFs();
  seedClaim(fs, "indigo", "2026-09-01", "2026-09-01T00:00:00.000Z");
  seedFailure(fs, "indigo", "2026-09-01-1", "2026-09-01T00:00:00.000Z");
  seedSlots(fs, "2026-11-01", "indigo", 1);
  const ctx = makeContext({ fs });
  await ctx.service.collectDaily(ENTRY);
  assert.deepEqual(NAMES(fs, "claims"), ["2026-11-18"]);
  assert.deepEqual(NAMES(fs, "failures"), []);
  assert.equal(ledgerCount(fs, "2026-11-01", "indigo"), 0);
});
