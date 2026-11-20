import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createStateStore,
  emptyEntry,
  entryOf,
  LOCK_STALE_MS,
  LOCK_WAIT_MS,
  mergeMediaCache,
  MEDIA_CACHE_CAP,
  normalizeState,
  recordTotals,
  RENAME_ATTEMPTS,
} from "../src/state.js";
import { makeFs, NOW, STATE_FILE } from "./helpers.js";

const LOCK = `${STATE_FILE}.lock`;

function manualClock() {
  const clock = { ms: NOW.getTime() };
  const sleeps = [];
  return {
    clock,
    sleeps,
    now: () => clock.ms,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.ms += ms;
    },
  };
}

test("a held lock makes the transaction wait with backoff and proceed once it is released", async () => {
  const fs = makeFs({ [LOCK]: "{}" });
  const timing = manualClock();
  fs.mtimes.set(LOCK, timing.clock.ms);
  const sleeps = [];
  const sleep = async (ms) => {
    sleeps.push(ms);
    if (sleeps.length === 4) fs.files.delete(LOCK);
  };
  const store = createStateStore({ file: STATE_FILE, fs, sleep, now: timing.now });
  await store.transaction(async (state, dirty) => {
    entryOf(state, "a").token = "t";
    dirty();
  });
  assert.deepEqual(sleeps, [25, 50, 100, 200]);
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).accounts.a.token, "t");
  assert.ok(!fs.files.has(LOCK));
});

test("the backoff is capped at 500 ms and a lock that never goes away times out after about 15 seconds", async () => {
  const fs = makeFs({ [LOCK]: "{}" });
  const timing = manualClock();
  fs.mtimes.set(LOCK, timing.clock.ms);
  const store = createStateStore({ file: STATE_FILE, fs, sleep: timing.sleep, now: timing.now });
  await assert.rejects(store.transaction(async () => "never"), /locked by another process/);
  assert.ok(timing.clock.ms - NOW.getTime() >= LOCK_WAIT_MS);
  assert.ok(timing.clock.ms - NOW.getTime() < LOCK_STALE_MS);
  assert.equal(Math.max(...timing.sleeps), 500);
  assert.ok(fs.files.has(LOCK));
  assert.ok(!fs.ops.some((op) => op[0] === "readFile"));
});

test("a lock older than 60 seconds is taken over", async () => {
  const fs = makeFs({ [LOCK]: JSON.stringify({ pid: 1, at: "2026-11-18T11:00:00.000Z" }) });
  fs.mtimes.set(LOCK, NOW.getTime() - LOCK_STALE_MS - 1000);
  const store = createStateStore({ file: STATE_FILE, fs, now: () => NOW.getTime() });
  assert.equal(await store.transaction(async () => "done"), "done");
  const parked = fs.ops.find((op) => op[0] === "rename" && op[1] === LOCK);
  assert.ok(parked[2].startsWith(`${LOCK}.stale.`));
  assert.match(parked[2], /\.stale\.\d+\.[0-9a-f]{8}$/);
  assert.ok(fs.ops.some((op) => op[0] === "rm" && op[1] === parked[2]));
  assert.ok(![...fs.files.keys()].some((name) => name.includes(".stale.") || name === LOCK));
});

test("losing the takeover rename to another process sends the loser back to the normal acquire", async () => {
  const fs = makeFs({ [LOCK]: "{}" });
  fs.mtimes.set(LOCK, NOW.getTime() - LOCK_STALE_MS - 1000);
  const realRename = fs.rename;
  fs.rename = async (from, to) => {
    if (from === LOCK) {
      fs.files.delete(LOCK);
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return realRename.call(fs, from, to);
  };
  const store = createStateStore({ file: STATE_FILE, fs, now: () => NOW.getTime() });
  assert.equal(await store.transaction(async () => "ok"), "ok");
});

test("a takeover rename that fails for another reason leaves the lock in place and waits", async () => {
  const fs = makeFs({ [LOCK]: "{}" });
  fs.mtimes.set(LOCK, NOW.getTime() - 10 * LOCK_STALE_MS);
  fs.rename = async () => {
    throw Object.assign(new Error("busy"), { code: "EPERM" });
  };
  const timing = manualClock();
  const store = createStateStore({ file: STATE_FILE, fs, sleep: timing.sleep, now: timing.now });
  await assert.rejects(store.transaction(async () => "never"), /locked by another process/);
  assert.ok(fs.files.has(LOCK));
});

test("the write is fenced: a lock taken away before the rename aborts the write and retries the transaction", async () => {
  const fs = makeFs();
  const sleep = async () => {
    fs.files.delete(LOCK);
  };
  const store = createStateStore({ file: STATE_FILE, fs, sleep, now: () => NOW.getTime() });
  let runs = 0;
  await store.transaction(async (state, dirty) => {
    runs += 1;
    entryOf(state, "a").token = `run-${runs}`;
    dirty();
    if (runs === 1) fs.files.set(LOCK, JSON.stringify({ pid: 99, owner: "someone-else" }));
  });
  assert.equal(runs, 2);
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).accounts.a.token, "run-2");
  assert.equal(fs.ops.filter((op) => op[0] === "rename" && op[2] === STATE_FILE).length, 1);
  assert.ok(![...fs.files.keys()].some((name) => name.endsWith(".tmp")));
  assert.ok(!fs.files.has(LOCK));
});

test("a transaction that keeps losing its lock gives up and never writes", async () => {
  const fs = makeFs();
  const sleep = async () => {
    fs.files.delete(LOCK);
  };
  const store = createStateStore({ file: STATE_FILE, fs, sleep, now: () => NOW.getTime() });
  await assert.rejects(
    store.transaction(async (state, dirty) => {
      dirty();
      fs.files.set(LOCK, JSON.stringify({ pid: 99, owner: "someone-else" }));
    }),
    /lock was lost to another process/
  );
  assert.ok(!fs.files.has(STATE_FILE));
});

test("release never deletes a lock that now belongs to someone else", async () => {
  const fs = makeFs();
  const store = createStateStore({ file: STATE_FILE, fs, now: () => NOW.getTime() });
  await store.transaction(async () => {
    fs.files.set(LOCK, JSON.stringify({ pid: 99, owner: "someone-else" }));
  });
  assert.equal(JSON.parse(fs.files.get(LOCK)).owner, "someone-else");
});

test("a lock younger than 60 seconds is respected", async () => {
  const fs = makeFs({ [LOCK]: "{}" });
  fs.mtimes.set(LOCK, NOW.getTime() - LOCK_STALE_MS + 30000);
  const timing = manualClock();
  const store = createStateStore({ file: STATE_FILE, fs, sleep: timing.sleep, now: timing.now });
  await assert.rejects(store.transaction(async () => "never"), /locked by another process/);
  assert.ok(fs.files.has(LOCK));
});

test("a lock that disappears between the open and the stat is retried at once", async () => {
  const fs = makeFs({ [LOCK]: "{}" });
  const realStat = fs.stat;
  fs.stat = async (target) => {
    fs.files.delete(LOCK);
    return realStat.call(fs, target);
  };
  const store = createStateStore({ file: STATE_FILE, fs, now: () => NOW.getTime() });
  assert.equal(await store.transaction(async () => "ok"), "ok");
});

test("an unreadable lock stat is treated as held", async () => {
  const fs = makeFs({ [LOCK]: "{}" });
  fs.stat = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  const timing = manualClock();
  const store = createStateStore({ file: STATE_FILE, fs, sleep: timing.sleep, now: timing.now });
  await assert.rejects(store.transaction(async () => "never"), /locked by another process/);
});

test("lock failures other than a held lock are reported and leave no lock behind", async () => {
  const fs = makeFs();
  fs.failures.add("openDenied");
  const store = createStateStore({ file: STATE_FILE, fs });
  await assert.rejects(store.transaction(async () => "never"), /could not be locked: EACCES/);
  fs.failures.clear();
  fs.failures.add("lockWrite");
  await assert.rejects(store.transaction(async () => "never"), /could not be locked: ENOSPC/);
  assert.ok(!fs.files.has(LOCK));
  fs.failures.clear();
  const odd = makeFs();
  odd.open = async () => {
    throw new Error("odd");
  };
  await assert.rejects(createStateStore({ file: STATE_FILE, fs: odd }).transaction(async () => "never"), /could not be locked: unknown error/);
  const oddWrite = makeFs();
  const realOpen = oddWrite.open;
  oddWrite.open = async (...args) => {
    await realOpen.apply(oddWrite, args);
    return {
      writeFile: async () => {
        throw new Error("odd");
      },
      close: async () => {
        throw new Error("close failed");
      },
    };
  };
  await assert.rejects(createStateStore({ file: STATE_FILE, fs: oddWrite }).transaction(async () => "never"), /could not be locked: unknown error/);
});

test("the lock is released when the transaction function throws or the write fails", async () => {
  const fs = makeFs();
  const store = createStateStore({ file: STATE_FILE, fs });
  await assert.rejects(
    store.transaction(async () => {
      throw new Error("boom");
    }),
    /boom/
  );
  assert.ok(!fs.files.has(LOCK));
  fs.failures.add("writeFile");
  await assert.rejects(store.transaction(async (state, dirty) => dirty()), /could not be written/);
  assert.ok(!fs.files.has(LOCK));
});

test("rename is retried on EBUSY and gives up on a persistent EPERM", async () => {
  const fs = makeFs();
  const sleeps = [];
  const store = createStateStore({ file: STATE_FILE, fs, sleep: async (ms) => sleeps.push(ms) });
  fs.failures.add("renameOnce");
  await store.transaction(async (state, dirty) => {
    entryOf(state, "a").token = "t";
    dirty();
  });
  assert.deepEqual(sleeps, [20]);
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).accounts.a.token, "t");
  assert.equal(fs.ops.filter((op) => op[0] === "rename").length, 2);
  sleeps.length = 0;
  fs.failures.add("rename");
  await assert.rejects(store.transaction(async (state, dirty) => dirty()), /could not be written: EPERM/);
  assert.deepEqual(sleeps, [20, 40, 80, 160]);
  assert.equal(RENAME_ATTEMPTS, 5);
  assert.deepEqual([...fs.files.keys()], [STATE_FILE]);
});

test("each process writes its own tmp file name", async () => {
  const fs = makeFs();
  const first = createStateStore({ file: STATE_FILE, fs, pid: 111, random: () => "aaaaaaaa" });
  const second = createStateStore({ file: STATE_FILE, fs, pid: 222, random: () => "bbbbbbbb" });
  await first.transaction(async (state, dirty) => dirty());
  await second.transaction(async (state, dirty) => dirty());
  const temps = fs.ops.filter((op) => op[0] === "writeFile").map((op) => op[1]);
  assert.deepEqual(temps, [`${STATE_FILE}.111.aaaaaaaa.tmp`, `${STATE_FILE}.222.bbbbbbbb.tmp`]);
});

test("two processes on one file never lose each other's writes", async () => {
  const shared = new Map();
  const fsA = makeFs({}, { files: shared });
  const fsB = makeFs({}, { files: shared });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const slowRename = fsA.rename;
  fsA.rename = async (...args) => {
    await gate;
    return slowRename.apply(fsA, args);
  };
  const tick = async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
  };
  const storeA = createStateStore({ file: STATE_FILE, fs: fsA, sleep: tick, now: () => NOW.getTime(), pid: 1 });
  const storeB = createStateStore({ file: STATE_FILE, fs: fsB, sleep: tick, now: () => NOW.getTime(), pid: 2 });
  const a = storeA.transaction(async (state, dirty) => {
    recordTotals(entryOf(state, "acc"), "2026-11-01", { followers: 1, follows: 1, mediaCount: 1 });
    dirty();
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const b = storeB.transaction(async (state, dirty) => {
    recordTotals(entryOf(state, "acc"), "2026-11-02", { followers: 2, follows: 2, mediaCount: 2 });
    dirty();
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(!fsB.ops.some((op) => op[0] === "readFile"));
  release();
  await Promise.all([a, b]);
  const history = JSON.parse(shared.get(STATE_FILE)).accounts.acc.history;
  assert.deepEqual(Object.keys(history).sort(), ["2026-11-01", "2026-11-02"]);
  assert.ok(![...shared.keys()].some((name) => name.endsWith(".tmp") || name.endsWith(".lock")));
});

test("mergeMediaCache keeps the newest posts up to the cap", () => {
  const entry = emptyEntry();
  const items = {};
  for (let index = 0; index < MEDIA_CACHE_CAP + 4; index++) {
    items[`m${index}`] = {
      fetchedAt: "2026-11-18T00:00:00.000Z",
      publishedAt: `2026-${String(1 + (index % 9)).padStart(2, "0")}-01T00:00:00.000Z`,
      values: { reach: index, views: null, total_interactions: 1 },
    };
  }
  mergeMediaCache(entry, items);
  assert.equal(Object.keys(entry.mediaCache).length, MEDIA_CACHE_CAP);
  mergeMediaCache(entry, {
    fresh: { fetchedAt: "2026-11-18T00:00:00.000Z", publishedAt: "2026-12-31T00:00:00.000Z", values: { reach: 1, views: 1, total_interactions: 1 } },
  });
  assert.ok(entry.mediaCache.fresh);
});

test("normalizeState keeps seeds, refresh bookkeeping and well formed media cache rows", () => {
  const state = normalizeState({
    accounts: {
      a: {
        token: "t",
        seedHash: "h2",
        adoptedSeeds: ["h1", 5, ""],
        refreshFailedAt: "2026-11-18T00:00:00.000Z",
        refreshError: "HTTP 500",
        mediaCache: {
          m1: { fetchedAt: "2026-11-18T00:00:00.000Z", publishedAt: "2026-11-01T00:00:00.000Z", values: { reach: 4, views: "x" } },
          m2: { fetchedAt: "", publishedAt: "x", values: {} },
          m3: "junk",
          m4: { fetchedAt: "a", publishedAt: "b", values: "bad" },
        },
      },
      b: { token: "t", seedHash: null },
      z: { mediaCache: [] },
    },
  });
  assert.deepEqual(state.accounts.a.adoptedSeeds, ["h1", "h2"]);
  assert.equal(state.accounts.a.refreshError, "HTTP 500");
  assert.deepEqual(Object.keys(state.accounts.a.mediaCache), ["m1"]);
  assert.deepEqual(state.accounts.a.mediaCache.m1.values, { reach: 4, views: null, total_interactions: null });
  assert.deepEqual(state.accounts.b.adoptedSeeds, []);
  assert.deepEqual(state.accounts.z.mediaCache, {});
});
