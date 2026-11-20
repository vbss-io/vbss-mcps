import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createStateStore, LOCK_STALE_MS, LOCK_TIMEOUT_MS, MAX_HISTORY_DAYS } from "../src/state.js";
import { makeFs, STATE_PATH, stateOf } from "./helpers.js";

const TOTALS = { followers: 10, likes: 20, videos: 3 };
const LOCK = `${STATE_PATH}.lock`;
const TMP = `${STATE_PATH}.tmp`;
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const tempRoots = [];

after(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function fakeClock(start = 0) {
  const clock = { ms: start, delays: [] };
  clock.now = () => clock.ms;
  clock.sleep = async (delay) => {
    clock.delays.push(delay);
    clock.ms += delay;
  };
  return clock;
}

function build(fs, clock = fakeClock(), extra = {}) {
  return { clock, store: createStateStore({ path: STATE_PATH, fs, now: clock.now, sleep: clock.sleep, ...extra }) };
}

function lockContent(at, owner = "someone-else") {
  return JSON.stringify({ pid: 1, at, owner });
}

test("a missing state file reads as empty and the first write is lock, tmp, rename (owner only), unlock", async () => {
  const fs = makeFs();
  const { store } = build(fs);
  assert.deepEqual(await store.read(), { version: 1, accounts: {} });
  assert.equal(await store.getAccount("retro"), null);
  assert.deepEqual(await store.getHistory("retro"), {});
  await store.saveTokens("retro", { refreshToken: "rft.abcdefghij" });
  const sequence = fs.ops.map((op) => op[0]).filter((kind) => ["lock", "mkdir", "write", "rename", "unlock"].includes(kind));
  assert.deepEqual(sequence, ["lock", "mkdir", "write", "rename", "unlock"]);
  const lock = fs.ops.find((op) => op[0] === "lock");
  assert.deepEqual([lock[1], lock[3]], [LOCK, "wx"]);
  const write = fs.ops.find((op) => op[0] === "write");
  assert.equal(write[1], TMP);
  assert.equal(write[2], 0o600);
  assert.deepEqual(fs.ops.find((op) => op[0] === "rename").slice(1), [TMP, STATE_PATH]);
  assert.ok(!fs.files.has(TMP) && !fs.files.has(LOCK));
  assert.equal(stateOf(fs).accounts.retro.refreshToken, "rft.abcdefghij");
});

test("an existing directory is tolerated and saving tokens keeps the history", async () => {
  const fs = makeFs();
  fs.failOn = "mkdir";
  const { store } = build(fs);
  await store.recordTotals("retro", "2026-11-18", TOTALS);
  await store.saveTokens("retro", { accessToken: "act.tokentokentoken" });
  const account = stateOf(fs).accounts.retro;
  assert.equal(account.accessToken, "act.tokentokentoken");
  assert.deepEqual(account.history["2026-11-18"], TOTALS);
});

test("a corrupt or odd state file is refused and never overwritten, and the lock is released", async () => {
  for (const [content, pattern] of [["{not json", /not valid JSON/], ["[]", /unexpected shape/], ['{"accounts": []}', /unexpected shape/]]) {
    const fs = makeFs({ [STATE_PATH]: content });
    const { store } = build(fs);
    await assert.rejects(store.saveTokens("retro", { refreshToken: "rft.abcdefghij" }), pattern);
    assert.equal(fs.files.get(STATE_PATH), content);
    assert.ok(!fs.files.has(LOCK));
  }
  const denied = makeFs();
  denied.readFile = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  await assert.rejects(build(denied).store.read(), /failed to read the state file \(EACCES\)/);
  const odd = makeFs();
  odd.readFile = async () => {
    throw new Error("no code");
  };
  await assert.rejects(build(odd).store.read(), /\(unknown\)/);
});

test("a failed tmp write cleans the temporary file, keeps the old state and does not leak contents", async () => {
  const fs = makeFs({ [STATE_PATH]: JSON.stringify({ version: 1, accounts: { retro: { refreshToken: "rft.oldoldoldold" } } }) });
  const { store } = build(fs);
  fs.failOn = "write";
  const error = await store.saveTokens("retro", { refreshToken: "rft.newnewnewnew" }).catch((caught) => caught);
  assert.match(error.message, /failed to write the state file/);
  assert.ok(!error.message.includes("rft."));
  assert.equal(stateOf(fs).accounts.retro.refreshToken, "rft.oldoldoldold");
  assert.ok(!fs.files.has(TMP) && !fs.files.has(LOCK));
  fs.failOn = null;
  await store.saveTokens("retro", { refreshToken: "rft.newnewnewnew" });
  assert.equal(stateOf(fs).accounts.retro.refreshToken, "rft.newnewnewnew");
});

test("the rename is retried with backoff on EPERM, EBUSY and EACCES and then succeeds", async () => {
  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    const fs = makeFs();
    fs.failCounts.rename = 2;
    fs.failCode = code;
    const { store, clock } = build(fs);
    await store.saveTokens("retro", { refreshToken: "rft.retryretryretry" });
    assert.deepEqual(clock.delays, [50, 100]);
    assert.equal(stateOf(fs).accounts.retro.refreshToken, "rft.retryretryretry");
    assert.equal(fs.ops.filter((op) => op[0] === "rename").length, 3);
    assert.ok(!fs.files.has(TMP));
  }
});

test("when the rename never succeeds the tmp file keeps the rotated token, the error says where, and the next write applies it", async () => {
  const fs = makeFs({ [STATE_PATH]: JSON.stringify({ version: 1, accounts: { retro: { refreshToken: "rft.oldoldoldold" } } }) });
  const { store, clock } = build(fs);
  fs.failOn = "rename";
  const error = await store.saveTokens("retro", { refreshToken: "rft.rotatedrotated" }).catch((caught) => caught);
  assert.match(error.message, /failed to replace the state file \(EPERM\)/);
  assert.ok(error.message.includes(TMP));
  assert.ok(error.message.includes("rotated refresh token"));
  assert.ok(!error.message.includes("rft."));
  assert.deepEqual(clock.delays, [50, 100, 200, 400, 800]);
  assert.equal(fs.ops.filter((op) => op[0] === "rename").length, 6);
  assert.equal(JSON.parse(fs.files.get(TMP)).accounts.retro.refreshToken, "rft.rotatedrotated");
  assert.equal(stateOf(fs).accounts.retro.refreshToken, "rft.oldoldoldold");
  assert.ok(!fs.files.has(LOCK));

  fs.failOn = null;
  await store.recordTotals("retro", "2026-11-18", TOTALS);
  const state = stateOf(fs).accounts.retro;
  assert.equal(state.refreshToken, "rft.rotatedrotated");
  assert.deepEqual(state.history["2026-11-18"], TOTALS);
  assert.ok(!fs.files.has(TMP));
});

test("a rename error that is not transient is not retried and still keeps the tmp file", async () => {
  const fs = makeFs();
  fs.failOn = "rename";
  fs.failCode = "ENOSPC";
  const { store, clock } = build(fs);
  await assert.rejects(store.saveTokens("retro", { refreshToken: "rft.abcdefghij" }), /\(ENOSPC\).*kept in/);
  assert.deepEqual(clock.delays, []);
  assert.ok(fs.files.has(TMP));
});

test("a leftover tmp from an interrupted write is promoted, a corrupt one is dropped, and an unpromotable one blocks writes", async () => {
  const promoted = makeFs({
    [STATE_PATH]: JSON.stringify({ version: 1, accounts: {} }),
    [TMP]: JSON.stringify({ version: 1, accounts: { retro: { refreshToken: "rft.fromtmpfromtmp" } } }),
  });
  await build(promoted).store.recordTotals("imag", "2026-11-18", TOTALS);
  assert.equal(stateOf(promoted).accounts.retro.refreshToken, "rft.fromtmpfromtmp");
  assert.ok(stateOf(promoted).accounts.imag.history["2026-11-18"]);

  const corrupt = makeFs({ [STATE_PATH]: JSON.stringify({ version: 1, accounts: { retro: { refreshToken: "rft.keepkeepkeep" } } }), [TMP]: '{"accounts": {"retro":' });
  await build(corrupt).store.recordTotals("retro", "2026-11-18", TOTALS);
  assert.equal(stateOf(corrupt).accounts.retro.refreshToken, "rft.keepkeepkeep");
  assert.ok(!corrupt.files.has(TMP));

  const stuck = makeFs({ [STATE_PATH]: JSON.stringify({ version: 1, accounts: {} }), [TMP]: JSON.stringify({ version: 1, accounts: { retro: { refreshToken: "rft.stuckstuckstuck" } } }) });
  stuck.failOn = "rename";
  const error = await build(stuck).store.recordTotals("retro", "2026-11-18", TOTALS).catch((caught) => caught);
  assert.match(error.message, /kept in/);
  assert.equal(JSON.parse(stuck.files.get(TMP)).accounts.retro.refreshToken, "rft.stuckstuckstuck");
  assert.deepEqual(stateOf(stuck).accounts, {});
});

test("recording totals is idempotent per day: unchanged values do not write, changed values overwrite the same day", async () => {
  const fs = makeFs();
  const { store } = build(fs);
  assert.equal(await store.recordTotals("retro", "2026-11-18", TOTALS), true);
  const writes = () => fs.ops.filter((op) => op[0] === "write").length;
  assert.equal(writes(), 1);
  assert.equal(await store.recordTotals("retro", "2026-11-18", { ...TOTALS }), false);
  assert.equal(writes(), 1);
  assert.equal(await store.recordTotals("retro", "2026-11-18", { ...TOTALS, followers: 11 }), true);
  assert.equal(writes(), 2);
  assert.deepEqual(Object.keys(stateOf(fs).accounts.retro.history), ["2026-11-18"]);
  assert.equal(stateOf(fs).accounts.retro.history["2026-11-18"].followers, 11);
  await store.recordTotals("imag", "2026-11-18", TOTALS);
  assert.deepEqual(Object.keys(stateOf(fs).accounts).sort(), ["imag", "retro"]);
});

test("history is capped per account at 1000 days keeping the newest", async () => {
  const fs = makeFs();
  const { store } = build(fs, fakeClock(), { maxHistoryDays: 3 });
  for (const day of ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14"]) {
    await store.recordTotals("retro", day, TOTALS);
  }
  assert.deepEqual(Object.keys(stateOf(fs).accounts.retro.history), ["2026-11-12", "2026-11-13", "2026-11-14"]);
  assert.equal(MAX_HISTORY_DAYS, 1000);
  const big = {};
  for (let index = 0; index < MAX_HISTORY_DAYS; index++) {
    big[new Date(Date.UTC(2020, 0, 1 + index)).toISOString().slice(0, 10)] = TOTALS;
  }
  const full = makeFs({ [STATE_PATH]: JSON.stringify({ version: 1, accounts: { retro: { history: big } } }) });
  await build(full).store.recordTotals("retro", "2026-11-18", TOTALS);
  const days = Object.keys(stateOf(full).accounts.retro.history);
  assert.equal(days.length, 1000);
  assert.ok(!days.includes("2020-01-01"));
  assert.ok(days.includes("2026-11-18"));
});

test("concurrent updates in one process are serialized and none is lost", async () => {
  const fs = makeFs();
  const { store } = build(fs);
  await Promise.all([
    store.recordTotals("retro", "2026-11-16", TOTALS),
    store.recordTotals("retro", "2026-11-17", TOTALS),
    store.recordTotals("retro", "2026-11-18", TOTALS),
    store.saveTokens("retro", { refreshToken: "rft.concurrentconc" }),
  ]);
  const account = stateOf(fs).accounts.retro;
  assert.equal(Object.keys(account.history).length, 3);
  assert.equal(account.refreshToken, "rft.concurrentconc");
});

test("mutate returns the task value and writes only when the task reports a change", async () => {
  const fs = makeFs();
  const { store } = build(fs);
  assert.equal(await store.mutate(async () => ({ changed: false, value: "same" })), "same");
  assert.equal(await store.mutate(async () => undefined), undefined);
  assert.equal(fs.ops.filter((op) => op[0] === "write").length, 0);
  assert.equal(await store.mutate(async (state) => {
    state.accounts.x = { a: 1 };
    return { changed: true, value: "wrote" };
  }), "wrote");
  assert.deepEqual(stateOf(fs).accounts.x, { a: 1 });
});

test("a held lock makes the writer wait with backoff and give up after 15 s without touching the state", async () => {
  const fs = makeFs({ [LOCK]: lockContent(0) });
  const { store, clock } = build(fs, fakeClock(0));
  const error = await store.saveTokens("retro", { refreshToken: "rft.abcdefghij" }).catch((caught) => caught);
  assert.match(error.message, /timed out after 15 s waiting for the state file lock/);
  assert.equal(LOCK_TIMEOUT_MS, 15000);
  assert.ok(clock.ms >= 15000);
  assert.deepEqual(clock.delays.slice(0, 6), [25, 50, 100, 200, 400, 500]);
  assert.ok(clock.delays.every((delay) => delay <= 500));
  assert.equal(fs.files.get(LOCK), lockContent(0));
  assert.ok(!fs.files.has(STATE_PATH));
});

test("a lock older than 60 s is taken over, a younger one is respected", async () => {
  assert.equal(LOCK_STALE_MS, 60000);
  const stale = makeFs({ [LOCK]: lockContent(-61000) });
  const { store } = build(stale, fakeClock(0));
  await store.saveTokens("retro", { refreshToken: "rft.takeovertakeov" });
  assert.equal(stateOf(stale).accounts.retro.refreshToken, "rft.takeovertakeov");
  assert.ok(!stale.files.has(LOCK));
  assert.ok(stale.ops.some((op) => op[0] === "unlock"));

  const young = makeFs({ [LOCK]: lockContent(-40000) });
  await assert.rejects(build(young, fakeClock(0)).store.saveTokens("retro", { refreshToken: "rft.abcdefghij" }), /timed out/);
});

test("a lock without a readable timestamp ages by its file time, and an unreadable file time counts as fresh", async () => {
  for (const content of ["garbage", "{}", '{"at":"yesterday"}']) {
    const fs = makeFs({ [LOCK]: content });
    const clock = fakeClock(Date.now() + 61000);
    await build(fs, clock).store.saveTokens("retro", { refreshToken: "rft.mtimemtimemtim" });
    assert.equal(stateOf(fs).accounts.retro.refreshToken, "rft.mtimemtimemtim");
  }
  const noStat = makeFs({ [LOCK]: "garbage" });
  noStat.stat = async () => {
    throw new Error("no stat");
  };
  await assert.rejects(build(noStat, fakeClock(Date.now() + 61000)).store.saveTokens("retro", { refreshToken: "rft.abcdefghij" }), /timed out/);
});

test("lock races: a vanished lock is retried at once, a replaced lock is not removed, an unreadable lock is waited for", async () => {
  const vanished = makeFs({ [LOCK]: lockContent(0) });
  const originalRead = vanished.readFile.bind(vanished);
  let reads = 0;
  vanished.readFile = async (path) => {
    if (path === LOCK && reads++ === 0) {
      vanished.files.delete(LOCK);
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return originalRead(path);
  };
  const first = build(vanished, fakeClock(0));
  await first.store.saveTokens("retro", { refreshToken: "rft.abcdefghij" });
  assert.deepEqual(first.clock.delays, []);

  const replaced = makeFs({ [LOCK]: lockContent(-61000) });
  const replacedRead = replaced.readFile.bind(replaced);
  let lockReads = 0;
  replaced.readFile = async (path) => {
    if (path === LOCK) {
      lockReads += 1;
      if (lockReads === 2) replaced.files.set(LOCK, lockContent(0, "fresh-owner"));
    }
    return replacedRead(path);
  };
  await assert.rejects(build(replaced, fakeClock(0)).store.saveTokens("retro", { refreshToken: "rft.abcdefghij" }), /timed out/);
  assert.equal(replaced.files.get(LOCK), lockContent(0, "fresh-owner"));

  const secondGone = makeFs({ [LOCK]: lockContent(-61000) });
  const secondRead = secondGone.readFile.bind(secondGone);
  let attempts = 0;
  secondGone.readFile = async (path) => {
    if (path === LOCK && ++attempts === 2) {
      secondGone.files.delete(LOCK);
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return secondRead(path);
  };
  await build(secondGone, fakeClock(0)).store.saveTokens("retro", { refreshToken: "rft.abcdefghij" });

  const unreadable = makeFs({ [LOCK]: lockContent(-61000) });
  unreadable.readFile = async (path) => {
    if (path === LOCK) throw Object.assign(new Error("denied"), { code: "EACCES" });
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  };
  await assert.rejects(build(unreadable, fakeClock(0)).store.saveTokens("retro", { refreshToken: "rft.abcdefghij" }), /timed out/);
});

test("the lock is always released by its owner: on task errors, and never when someone else owns it", async () => {
  const fs = makeFs();
  const { store } = build(fs);
  await assert.rejects(store.mutate(async () => {
    throw new Error("task failed");
  }), /task failed/);
  assert.ok(!fs.files.has(LOCK));
  await store.saveTokens("retro", { refreshToken: "rft.abcdefghij" });

  const stolen = makeFs();
  await build(stolen).store.mutate(async () => {
    stolen.files.set(LOCK, lockContent(0, "other-owner"));
    return { changed: false };
  });
  assert.equal(stolen.files.get(LOCK), lockContent(0, "other-owner"));

  const gone = makeFs();
  await build(gone).store.mutate(async () => {
    gone.files.delete(LOCK);
    return { changed: false };
  });

  const stuck = makeFs();
  stuck.rm = async (path) => {
    if (path.endsWith(".lock")) throw new Error("cannot remove");
  };
  await build(stuck).store.mutate(async () => ({ changed: false }));
});

test("a lock that cannot be created for another reason fails with a clear message", async () => {
  const fs = makeFs();
  const original = fs.writeFile.bind(fs);
  fs.writeFile = async (path, data, options) => {
    if (path === LOCK) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return original(path, data, options);
  };
  await assert.rejects(build(fs).store.saveTokens("retro", { refreshToken: "rft.abcdefghij" }), /failed to take the state file lock \(EACCES\)/);
});

test("the default file system writes a real file atomically inside a temp directory under the package", async () => {
  const root = mkdtempSync(join(TEST_DIR, ".tmp-state-"));
  tempRoots.push(root);
  const path = join(root, "nested", "state.json");
  mkdirSync(join(root, "nested"));
  const store = createStateStore({ path });
  await store.saveTokens("retro", { refreshToken: "rft.realrealreal" });
  await store.recordTotals("retro", "2026-11-18", TOTALS);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).accounts.retro.history["2026-11-18"].videos, 3);
  assert.deepEqual(readdirSync(join(root, "nested")), ["state.json"]);
  const other = createStateStore({ path });
  await Promise.all([other.recordTotals("retro", "2026-11-19", TOTALS), store.recordTotals("retro", "2026-11-20", TOTALS)]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, "utf8")).accounts.retro.history), ["2026-11-18", "2026-11-19", "2026-11-20"]);
  assert.deepEqual(readdirSync(join(root, "nested")), ["state.json"]);
});
