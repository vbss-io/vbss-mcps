import assert from "node:assert/strict";
import test from "node:test";
import { signatureOf } from "../src/state.js";
import {
  filesUnder,
  historyDaysOf,
  ledgerCount,
  makeConfig,
  makeContext,
  makeFs,
  readJsonFile,
  seedClaim,
  seedFailure,
  seedFile,
  seedHistory,
  seedSlots,
  STATE_DIR,
} from "./helpers.js";

const KEY = "indigo";
const DAY = "2026-11-18";

test("reserve takes slots 1..budget in order and then refuses", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 3 }) });
  const slots = [];
  for (let index = 0; index < 5; index++) slots.push(await ctx.state.reserve(KEY, "live"));
  assert.deepEqual(slots, [1, 2, 3, null, null]);
  assert.equal(ledgerCount(ctx.fs, DAY, KEY), 3);
  const slot = readJsonFile(ctx.fs, `ledger/${DAY}/${KEY}/slot-2`);
  assert.equal(slot.purpose, "live");
  assert.equal(slot.pid, 1);
  assert.equal(await ctx.state.usedToday(KEY), 3);
});

test("slots are per project and per UTC day", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 1 }) });
  assert.equal(await ctx.state.reserve(KEY, "live"), 1);
  assert.equal(await ctx.state.reserve("ridge-line", "live"), 1);
  assert.equal(await ctx.state.reserve(KEY, "live"), null);
  ctx.clock.set("2026-11-19T00:00:01Z");
  assert.equal(await ctx.state.reserve(KEY, "live"), 1);
  assert.equal(ledgerCount(ctx.fs, "2026-11-19", KEY), 1);
});

test("slots already taken by another process are skipped", async () => {
  const fs = makeFs();
  seedSlots(fs, DAY, KEY, 2);
  const ctx = makeContext({ fs, config: makeConfig({ dailyBudget: 3 }) });
  assert.equal(await ctx.state.reserve(KEY, "live"), 3);
  assert.equal(await ctx.state.reserve(KEY, "live"), null);
});

test("concurrent reservations never hand out more than the budget", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 4 }) });
  const slots = await Promise.all(Array.from({ length: 20 }, () => ctx.state.reserve(KEY, "live")));
  assert.deepEqual(slots.filter((slot) => slot !== null).sort(), [1, 2, 3, 4]);
});

test("a reservation that fails to write keeps the slot taken and raises", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 2 }) });
  const realOpen = ctx.fs.open;
  ctx.fs.open = async (file, flag) => {
    const handle = await realOpen(file, flag);
    return {
      writeFile: async () => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      },
      close: handle.close,
    };
  };
  await assert.rejects(ctx.state.reserve(KEY, "live"), /disk full/);
  ctx.fs.open = realOpen;
  assert.equal(await ctx.state.reserve(KEY, "live"), 2);
});

test("exhaust takes every remaining slot up to the hard limit and ignores failures", async () => {
  const ctx = makeContext({ config: makeConfig({ dailyBudget: 2 }) });
  await ctx.state.reserve(KEY, "live");
  await ctx.state.exhaust(KEY);
  assert.equal(ledgerCount(ctx.fs, DAY, KEY), 10);
  assert.equal(await ctx.state.reserve(KEY, "live"), null);
  assert.equal(readJsonFile(ctx.fs, `ledger/${DAY}/${KEY}/slot-5`).purpose, "exhausted");

  const flaky = makeContext({ config: makeConfig({ dailyBudget: 2 }) });
  const realOpen = flaky.fs.open;
  let calls = 0;
  flaky.fs.open = async (file, flag) => {
    if (++calls === 2) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return realOpen(file, flag);
  };
  await flaky.state.exhaust(KEY);
  assert.equal(ledgerCount(flaky.fs, DAY, KEY), 9);
});

test("ledger folders older than 7 days are pruned once per process", async () => {
  const fs = makeFs();
  seedSlots(fs, "2026-11-01", KEY, 2);
  seedSlots(fs, "2026-11-11", KEY, 1);
  seedFile(fs, "ledger/not-a-day/file", "x");
  const ctx = makeContext({ fs });
  await ctx.state.reserve(KEY, "live");
  assert.equal(ledgerCount(fs, "2026-11-01", KEY), 0);
  assert.equal(ledgerCount(fs, "2026-11-11", KEY), 1);
  assert.ok(fs.files.has(`${STATE_DIR}/ledger/not-a-day/file`));
  seedSlots(fs, "2026-11-02", KEY, 1);
  await ctx.state.reserve(KEY, "live");
  assert.equal(ledgerCount(fs, "2026-11-02", KEY), 1);
});

test("a failing prune never blocks a reservation", async () => {
  const fs = makeFs();
  seedSlots(fs, "2026-11-01", KEY, 1);
  const ctx = makeContext({ fs });
  fs.rm = async () => {
    throw new Error("denied");
  };
  assert.equal(await ctx.state.reserve(KEY, "live"), 1);
});

test("the cache is keyed by a hash of the request, checks the signature and keeps 12 entries", async () => {
  const ctx = makeContext();
  const params = { numOfDays: 2, dimensions: ["OS"] };
  const signature = signatureOf(params);
  assert.equal(await ctx.state.readCache(KEY, signature), null);
  await ctx.state.writeCache(KEY, signature, { fetchedAt: "2026-11-18T10:00:00.000Z", ...params, blocks: [] });
  assert.equal((await ctx.state.readCache(KEY, signature)).fetchedAt, "2026-11-18T10:00:00.000Z");
  assert.equal(await ctx.state.readCache(KEY, signatureOf({ numOfDays: 3, dimensions: [] })), null);
  const [name] = filesUnder(ctx.fs, `cache/${KEY}/`);
  assert.match(name, /\/[0-9a-f]{24}\.json$/);
  ctx.fs.files.set(name, JSON.stringify({ signature: "other", blocks: [] }));
  assert.equal(await ctx.state.readCache(KEY, signature), null);

  for (let index = 0; index < 14; index++) {
    const dims = { numOfDays: 1, dimensions: [], index };
    await ctx.state.writeCache(KEY, `sig-${index}`, { fetchedAt: `2026-11-18T10:${String(index).padStart(2, "0")}:00.000Z`, ...dims, blocks: [] });
  }
  assert.equal(filesUnder(ctx.fs, `cache/${KEY}/`).length, 12);
  assert.equal(await ctx.state.readCache(KEY, "sig-0"), null);
  assert.ok(await ctx.state.readCache(KEY, "sig-13"));
});

test("cache files without a fetch time are the first to be evicted", async () => {
  const ctx = makeContext();
  for (let index = 0; index < 12; index++) {
    await ctx.state.writeCache(KEY, `s${index}`, { fetchedAt: `2026-11-18T10:${String(index).padStart(2, "0")}:00.000Z`, blocks: [] });
  }
  const [victim] = filesUnder(ctx.fs, `cache/${KEY}/`);
  ctx.fs.files.set(victim, JSON.stringify({ signature: "broken", blocks: [] }));
  await ctx.state.writeCache(KEY, "newest", { fetchedAt: "2026-11-18T11:00:00.000Z", blocks: [] });
  assert.equal(filesUnder(ctx.fs, `cache/${KEY}/`).length, 12);
  assert.equal(ctx.fs.files.has(victim), false);
});

test("history is one file per day, listed sorted, read by range and capped at 1000 days", async () => {
  const fs = makeFs();
  const ctx = makeContext({ fs });
  await ctx.state.writeHistory(KEY, "2026-11-16", { totals: { sessions: 1 } });
  await ctx.state.writeHistory(KEY, "2026-11-14", { totals: { sessions: 2 } });
  fs.files.set(`${STATE_DIR}/history/${KEY}/notes.txt`, "ignored");
  fs.files.set(`${STATE_DIR}/history/${KEY}/2026-11-15.json`, "{broken");
  assert.deepEqual(await ctx.state.historyDays(KEY), ["2026-11-14", "2026-11-15", "2026-11-16"]);
  assert.deepEqual(Object.keys(await ctx.state.historyRange(KEY, "2026-11-14", "2026-11-16")), ["2026-11-14", "2026-11-16"]);
  assert.deepEqual(Object.keys(await ctx.state.historyRange(KEY, "2026-11-15", "2026-11-15")), []);
  assert.equal((await ctx.state.readHistory(KEY, "2026-11-14")).totals.sessions, 2);
  assert.equal(await ctx.state.readHistory(KEY, "2020-01-01"), null);

  seedHistory(fs, KEY, "2020-01-01", {});
  seedHistory(fs, KEY, "2024-02-01", {});
  seedHistory(fs, KEY, "2024-03-01", {});
  seedClaim(fs, KEY, "2026-10-01", "2026-10-01T00:00:00.000Z");
  seedClaim(fs, KEY, "2026-10-01.retry", "2026-10-01T00:00:00.000Z");
  seedClaim(fs, KEY, "2026-11-17", "2026-11-17T00:00:00.000Z");
  seedFailure(fs, KEY, "2026-10-02-1", "2026-10-02T00:00:00.000Z");
  seedFile(fs, `claims/${KEY}/readme`, "keep");
  await ctx.state.prune(KEY, "2026-11-18");
  assert.deepEqual(historyDaysOf(fs, KEY), ["2024-03-01", "2026-11-14", "2026-11-15", "2026-11-16"]);
  assert.deepEqual(filesUnder(fs, `claims/${KEY}/`).map((name) => name.split("/").pop()), ["2026-11-17", "readme"]);
  assert.deepEqual(filesUnder(fs, `failures/${KEY}/`), []);
});

test("claims are exclusive, readable with their time and droppable", async () => {
  const ctx = makeContext();
  assert.equal(await ctx.state.claimInfo(KEY, DAY), null);
  assert.equal(await ctx.state.tryClaim(KEY, DAY), true);
  assert.equal(await ctx.state.tryClaim(KEY, DAY), false);
  assert.equal((await ctx.state.claimInfo(KEY, DAY)).at, Date.parse("2026-11-18T12:00:00Z"));
  await ctx.state.dropClaim(KEY, DAY);
  assert.equal(await ctx.state.claimInfo(KEY, DAY), null);
  await ctx.state.dropClaim(KEY, DAY);
});

test("a claim without a readable time falls back to the file time, then to now", async () => {
  const fs = makeFs();
  seedFile(fs, `claims/${KEY}/${DAY}`, "");
  fs.mtimes.set(`${STATE_DIR}/claims/${KEY}/${DAY}`, 5000);
  const ctx = makeContext({ fs });
  assert.equal((await ctx.state.claimInfo(KEY, DAY)).at, 5000);
  fs.stat = async () => {
    throw Object.assign(new Error("gone"), { code: "ENOENT" });
  };
  assert.equal((await ctx.state.claimInfo(KEY, DAY)).at, Date.parse("2026-11-18T12:00:00Z"));
});

test("failures take at most two slots per day and are read back with their times", async () => {
  const ctx = makeContext();
  await ctx.state.recordFailure(KEY, DAY);
  ctx.clock.advanceHours(4);
  await ctx.state.recordFailure(KEY, DAY);
  await ctx.state.recordFailure(KEY, DAY);
  assert.deepEqual(filesUnder(ctx.fs, `failures/${KEY}/`).map((name) => name.split("/").pop()), [`${DAY}-1`, `${DAY}-2`]);
  seedFailure(ctx.fs, KEY, "2026-11-17-1", "2026-11-17T23:00:00.000Z");
  seedFailure(ctx.fs, KEY, "2026-11-01-1", "2026-11-01T23:00:00.000Z");
  seedFile(ctx.fs, `failures/${KEY}/junk`, "x");
  const failures = await ctx.state.failuresSince(KEY, [DAY, "2026-11-17"]);
  assert.deepEqual(failures.map((failure) => failure.day).sort(), ["2026-11-17", DAY, DAY]);
  assert.ok(failures.every((failure) => !Number.isNaN(failure.at)));
});

test("attempt records are last writer wins", async () => {
  const ctx = makeContext();
  assert.equal(await ctx.state.readAttempt(KEY), null);
  await ctx.state.writeAttempt(KEY, { ok: false, status: 500 });
  await ctx.state.writeAttempt(KEY, { ok: true, status: 200 });
  assert.equal((await ctx.state.readAttempt(KEY)).ok, true);
});

test("init creates the state directory only when its parent exists and can be retried", async () => {
  const fs = makeFs({}, { dirs: ["/"] });
  const ctx = makeContext({ fs });
  await assert.rejects(ctx.state.reserve(KEY, "live"), /does not exist either/);
  fs.dirs.add("/state");
  assert.equal(await ctx.state.reserve(KEY, "live"), 1);
  assert.equal(fs.dirs.has(STATE_DIR), true);
});

test("a legacy JSON state file is imported once into an empty directory", async () => {
  const legacy = {
    projects: {
      indigo: {
        ledger: { day: DAY, count: 2 },
        lastCollectedDay: DAY,
        history: { "2026-11-17": { collectedAt: "2026-11-18T01:00:00.000Z", totals: { sessions: 5 }, devices: null }, "bad-day": {}, "2026-11-10": null },
        cache: {
          "1|": { fetchedAt: "2026-11-18T01:00:00.000Z", numOfDays: 1, dimensions: [], blocks: [] },
          broken: { fetchedAt: "x" },
        },
      },
      "../escape": { history: { "2026-11-17": {} } },
      empty: null,
      weird: { ledger: { day: "nope", count: "x" }, lastCollectedDay: 5, history: "no", cache: null },
    },
  };
  const fs = makeFs({ "/state/legacy.json": JSON.stringify(legacy) });
  const config = makeConfig({ legacyFile: "/state/legacy.json" });
  const ctx = makeContext({ fs, config });
  assert.equal(await ctx.state.usedToday(KEY), 2);
  assert.deepEqual(historyDaysOf(fs, KEY), ["2026-11-17"]);
  assert.equal(readJsonFile(fs, `history/${KEY}/2026-11-17.json`).totals.sessions, 5);
  assert.ok(fs.files.has(`${STATE_DIR}/claims/${KEY}/${DAY}`));
  assert.ok(await ctx.state.readCache(KEY, "1|"));
  assert.equal([...fs.files.keys()].some((name) => name.includes("escape")), false);

  seedHistory(fs, KEY, "2026-11-12", {});
  const again = makeContext({ fs, config });
  await again.state.init();
  assert.deepEqual(historyDaysOf(fs, KEY), ["2026-11-12", "2026-11-17"]);
});

test("the legacy import is skipped for a populated directory, a missing or invalid file", async () => {
  const populated = makeFs({ "/state/legacy.json": JSON.stringify({ projects: { indigo: { history: { "2026-11-17": {} } } } }) });
  seedSlots(populated, DAY, KEY, 1);
  await makeContext({ fs: populated, config: makeConfig({ legacyFile: "/state/legacy.json" }) }).state.init();
  assert.deepEqual(historyDaysOf(populated, KEY), []);

  const missing = makeContext({ config: makeConfig({ legacyFile: "/state/none.json" }) });
  await missing.state.init();
  assert.deepEqual(filesUnder(missing.fs, ""), []);

  const invalid = makeFs({ "/state/legacy.json": "garbage" });
  const ctx = makeContext({ fs: invalid, config: makeConfig({ legacyFile: "/state/legacy.json" }) });
  await ctx.state.init();
  assert.deepEqual(filesUnder(invalid, ""), []);

  const noProjects = makeFs({ "/state/legacy.json": "{}" });
  await makeContext({ fs: noProjects, config: makeConfig({ legacyFile: "/state/legacy.json" }) }).state.init();
  assert.deepEqual(filesUnder(noProjects, ""), []);
});
