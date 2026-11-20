import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  createStateStore,
  emptyEntry,
  entryOf,
  HISTORY_CAP_DAYS,
  INSIGHTS_CACHE_CAP_DAYS,
  mergeInsightsCache,
  normalizeState,
  recordTotals,
} from "../src/state.js";
import { addDays } from "../src/util.js";
import { makeFs, STATE_FILE } from "./helpers.js";

const tmpPattern = /\.\d+\.[0-9a-f]{8}\.tmp$/;

test("a missing state file reads as an empty state", async () => {
  const store = createStateStore({ file: STATE_FILE, fs: makeFs() });
  assert.deepEqual(await store.read(), { version: 1, accounts: {} });
});

test("a corrupt state file is refused, never overwritten", async () => {
  const fs = makeFs({ [STATE_FILE]: "{not json" });
  const store = createStateStore({ file: STATE_FILE, fs });
  await assert.rejects(store.read(), /not valid JSON/);
  await assert.rejects(store.transaction(async (state, dirty) => dirty()), /not valid JSON/);
  assert.equal(fs.files.get(STATE_FILE), "{not json");
  assert.ok(!fs.ops.some((op) => op[0] === "writeFile"));
});

test("a read failure other than ENOENT is reported without the path", async () => {
  const fs = makeFs();
  fs.readFile = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  const store = createStateStore({ file: STATE_FILE, fs });
  await assert.rejects(store.read(), /could not be read: EACCES/);
  fs.readFile = async () => {
    throw new Error("weird");
  };
  await assert.rejects(store.read(), /could not be read: unknown error/);
});

test("normalizeState keeps only well formed data", () => {
  assert.deepEqual(normalizeState(null), { version: 1, accounts: {} });
  assert.deepEqual(normalizeState({ accounts: "x" }), { version: 1, accounts: {} });
  const state = normalizeState({
    accounts: {
      a: {
        token: "t",
        seedHash: 5,
        obtainedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "",
        expiryKnown: true,
        history: { "2026-11-01": { followers: 5, follows: -1, mediaCount: "x" }, bad: { followers: 1 }, "2026-11-02": 4 },
        insightsCache: { "2026-11-01": { reach: 3, views: "x" }, bad: {}, "2026-11-02": 7 },
      },
      b: "junk",
      c: {},
    },
  });
  assert.deepEqual(Object.keys(state.accounts), ["a", "c"]);
  assert.equal(state.accounts.a.seedHash, null);
  assert.equal(state.accounts.a.expiresAt, null);
  assert.deepEqual(state.accounts.a.history, { "2026-11-01": { followers: 5, follows: null, mediaCount: null } });
  assert.deepEqual(state.accounts.a.insightsCache, { "2026-11-01": { reach: 3 } });
  assert.deepEqual(state.accounts.c, emptyEntry());
  const normalized = normalizeState({ accounts: { z: { history: [], insightsCache: [] } } });
  assert.deepEqual(normalized.accounts.z.history, {});
});

test("a dirty transaction writes a tmp file then renames it over the state file", async () => {
  const fs = makeFs();
  const store = createStateStore({ file: STATE_FILE, fs });
  await store.transaction(async (state, markDirty) => {
    entryOf(state, "ridgeline").token = "tok";
    markDirty();
  });
  assert.deepEqual(fs.ops.map((op) => op[0]), ["mkdir", "open", "readFile", "writeFile", "readFile", "rename", "readFile", "rm"]);
  assert.equal(fs.ops[0][1], path.dirname(STATE_FILE));
  assert.deepEqual(fs.ops[1].slice(1), [`${STATE_FILE}.lock`, "wx"]);
  assert.ok(fs.ops[3][1].startsWith(`${STATE_FILE}.`));
  assert.match(fs.ops[3][1], tmpPattern);
  assert.equal(fs.ops[4][1], `${STATE_FILE}.lock`);
  assert.deepEqual(fs.ops[5].slice(1), [fs.ops[3][1], STATE_FILE]);
  assert.equal(fs.ops[7][1], `${STATE_FILE}.lock`);
  assert.ok(![...fs.files.keys()].some((name) => name.endsWith(".tmp") || name.endsWith(".lock")));
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).accounts.ridgeline.token, "tok");
});

test("a clean transaction never writes the state file but still takes and drops the lock", async () => {
  const fs = makeFs();
  const store = createStateStore({ file: STATE_FILE, fs });
  assert.equal(await store.transaction(async () => 42), 42);
  assert.deepEqual(fs.ops.map((op) => op[0]), ["mkdir", "open", "readFile", "readFile", "rm"]);
  assert.equal(fs.files.size, 0);
});

test("a failed write removes the tmp file and keeps the previous state", async () => {
  const fs = makeFs({ [STATE_FILE]: JSON.stringify({ version: 1, accounts: { a: { token: "old" } } }) });
  const store = createStateStore({ file: STATE_FILE, fs });
  fs.failures.add("rename");
  await assert.rejects(
    store.transaction(async (state, dirty) => {
      entryOf(state, "a").token = "new";
      dirty();
    }),
    /could not be written: EPERM/
  );
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).accounts.a.token, "old");
  assert.deepEqual([...fs.files.keys()], [STATE_FILE]);
  fs.failures.clear();
  fs.failures.add("writeFile");
  await assert.rejects(store.transaction(async (state, dirty) => dirty()), /could not be written: ENOSPC/);
  fs.failures.clear();
  fs.failures.add("mkdirDenied");
  await assert.rejects(store.transaction(async (state, dirty) => dirty()), /could not be locked: EACCES/);
  fs.failures.clear();
  fs.writeFile = async () => {
    throw new Error("odd");
  };
  await assert.rejects(store.transaction(async (state, dirty) => dirty()), /could not be written: unknown error/);
  assert.deepEqual([...fs.files.keys()], [STATE_FILE]);
});

test("an existing parent directory is not an error", async () => {
  const fs = makeFs();
  const store = createStateStore({ file: STATE_FILE, fs });
  await store.transaction(async (state, dirty) => dirty());
  assert.ok(fs.files.has(STATE_FILE));
});

test("transactions are serialized and a failure does not block the next one", async () => {
  const fs = makeFs();
  const store = createStateStore({ file: STATE_FILE, fs });
  const order = [];
  const first = store.transaction(async (state, dirty) => {
    order.push("first:start");
    await new Promise((resolve) => setTimeout(resolve, 10));
    entryOf(state, "a").token = "one";
    dirty();
    order.push("first:end");
  });
  const second = store.transaction(async (state, dirty) => {
    order.push("second:start");
    entryOf(state, "a").history["2026-11-01"] = { followers: 1, follows: null, mediaCount: null };
    dirty();
  });
  const broken = store.transaction(async () => {
    throw new Error("boom");
  });
  const third = store.transaction(async (state) => entryOf(state, "a").token);
  await Promise.all([first, second]);
  await assert.rejects(broken, /boom/);
  assert.equal(await third, "one");
  assert.deepEqual(order, ["first:start", "first:end", "second:start"]);
  const saved = JSON.parse(fs.files.get(STATE_FILE)).accounts.a;
  assert.equal(saved.token, "one");
  assert.equal(saved.history["2026-11-01"].followers, 1);
});

test("recordTotals is idempotent per day and overwrites with the latest totals", () => {
  const entry = emptyEntry();
  recordTotals(entry, "2026-11-18", { followers: 10, follows: 2, mediaCount: 3 });
  recordTotals(entry, "2026-11-18", { followers: 12, mediaCount: 4 });
  assert.deepEqual(entry.history, { "2026-11-18": { followers: 12, follows: null, mediaCount: 4 } });
});

test("history is capped at 1000 days dropping the oldest", () => {
  const entry = emptyEntry();
  for (let index = 0; index < HISTORY_CAP_DAYS + 5; index++) {
    recordTotals(entry, addDays("2020-01-01", index), { followers: index, follows: 0, mediaCount: 0 });
  }
  const days = Object.keys(entry.history).sort();
  assert.equal(days.length, HISTORY_CAP_DAYS);
  assert.equal(days[0], addDays("2020-01-01", 5));
  assert.equal(entry.history[days[days.length - 1]].followers, HISTORY_CAP_DAYS + 4);
});

test("mergeInsightsCache merges per day and caps the cache", () => {
  const entry = emptyEntry();
  mergeInsightsCache(entry, { "2026-11-01": { reach: 1 } });
  mergeInsightsCache(entry, { "2026-11-01": { views: 2 } });
  assert.deepEqual(entry.insightsCache["2026-11-01"], { reach: 1, views: 2 });
  for (let index = 0; index < INSIGHTS_CACHE_CAP_DAYS + 3; index++) {
    mergeInsightsCache(entry, { [addDays("2025-01-01", index)]: { reach: index } });
  }
  assert.equal(Object.keys(entry.insightsCache).length, INSIGHTS_CACHE_CAP_DAYS);
});
