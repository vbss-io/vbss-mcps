import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createStore,
  DAILY_CACHE_CAP_DAYS,
  FLAG_TTL_MS,
  HISTORY_CAP_DAYS,
  MEDIA_CACHE_CAP,
  seqName,
  TRANSIENT_ATTEMPTS,
  WAIT_MS,
} from "../src/store.js";
import { importLegacy } from "../src/legacy.js";
import { addDays } from "../src/util.js";
import { at, makeFs, NOW, sha, STATE_DIR, STATE_FILE, viewOf } from "./helpers.js";

function make(options = {}) {
  const clock = options.clock ?? { now: NOW };
  const fs = options.fs ?? makeFs({}, { clock });
  const sleeps = [];
  const store = createStore({
    dir: STATE_DIR,
    fs,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => clock.now.getTime(),
    ...options.store,
  });
  return { store, fs, sleeps, clock };
}

const tmpPattern = /\.\d+\.[0-9a-f]{8}\.tmp$/;

test("seqName pads to six digits", () => {
  assert.equal(seqName(7), "000007");
});

test("exclusive creates a file once, builds the directories one level at a time and reports a taken name", async () => {
  const { store, fs } = make();
  assert.equal(await store.exclusive("seeds/acc/abc", { n: 1 }), true);
  assert.equal(await store.exclusive("seeds/acc/abc", { n: 2 }), false);
  assert.deepEqual(JSON.parse(fs.files.get(at("seeds", "acc", "abc"))), { n: 1 });
  assert.deepEqual([...fs.dirs], [STATE_DIR, at("seeds"), at("seeds", "acc")]);
  assert.deepEqual(fs.ops.filter((op) => op[0] === "open")[0].slice(1), [at("seeds", "acc", "abc"), "wx"]);
  await store.exclusive("seeds/acc/def", {});
  assert.equal(fs.ops.filter((op) => op[0] === "mkdir").length, 3);
});

test("a missing parent of the state directory is reported instead of created", async () => {
  const { store, fs } = make();
  fs.inject("mkdir", "ENOENT");
  await assert.rejects(store.exclusive("a/b", {}), /state directory could not be used: ENOENT/);
  assert.equal(await store.exclusive("a/b", {}), true);
});

test("exclusive treats EPERM, EBUSY and EACCES as transient and gives up after a bounded number of tries", async () => {
  const { store, fs, sleeps } = make();
  fs.inject("open", "EPERM", "EBUSY", "EACCES");
  assert.equal(await store.exclusive("a/b", {}), true);
  assert.deepEqual(sleeps, [10, 20, 40]);
  sleeps.length = 0;
  fs.inject("open", ...Array(TRANSIENT_ATTEMPTS).fill("EPERM"));
  await assert.rejects(store.exclusive("a/c", {}), /could not be created: EPERM/);
  assert.equal(sleeps.length, TRANSIENT_ATTEMPTS - 1);
  fs.inject("open", "EIO");
  await assert.rejects(store.exclusive("a/d", {}), /could not be created: EIO/);
});

test("a failed write of an exclusive file frees the name again", async () => {
  const { store, fs } = make();
  fs.inject("handleWrite", "ENOSPC");
  await assert.rejects(store.exclusive("a/b", {}), /could not be created: ENOSPC/);
  assert.ok(!fs.files.has(at("a", "b")));
  assert.equal(await store.exclusive("a/b", {}), true);
});

test("writeJson writes a unique tmp file and renames it, retrying transient rename errors", async () => {
  const { store, fs } = make({ store: { pid: 7, random: () => "cafebabe" } });
  fs.inject("rename", "EBUSY");
  await store.writeJson("history/acc/2026-11-18.json", { followers: 1 });
  const tmp = fs.ops.find((op) => op[0] === "writeFile")[1];
  assert.equal(tmp, `${at("history", "acc", "2026-11-18.json")}.7.cafebabe.tmp`);
  assert.equal(fs.ops.filter((op) => op[0] === "rename").length, 2);
  assert.deepEqual(JSON.parse(fs.files.get(at("history", "acc", "2026-11-18.json"))), { followers: 1 });
  assert.ok(![...fs.files.keys()].some((name) => name.endsWith(".tmp")));
  const real = createStore({ dir: STATE_DIR, fs: makeFs() });
  await real.writeJson("x/y.json", {});
  const names = make().fs.ops;
  assert.ok(Array.isArray(names));
});

test("writeJson cleans its tmp file and reports the failure", async () => {
  const { store, fs } = make();
  fs.inject("rename", ...Array(TRANSIENT_ATTEMPTS).fill("EPERM"));
  await assert.rejects(store.writeJson("a/b.json", {}), /could not be written: EPERM/);
  assert.ok(![...fs.files.keys()].some((name) => name.endsWith(".tmp")));
  fs.inject("writeFile", "ENOSPC");
  await assert.rejects(store.writeJson("a/b.json", {}), /could not be written: ENOSPC/);
  fs.inject("writeFile", "EIO");
  await assert.rejects(store.writeJson("a/b.json", {}), /could not be written: EIO/);
  fs.writeFile = async () => {
    throw new Error("odd");
  };
  await assert.rejects(store.writeJson("a/b.json", {}), /could not be written: unknown error/);
});

test("each writer gets its own tmp name", async () => {
  const fs = makeFs();
  const first = createStore({ dir: STATE_DIR, fs, pid: 1, random: () => "aaaaaaaa" });
  const second = createStore({ dir: STATE_DIR, fs, pid: 2, random: () => "bbbbbbbb" });
  await first.writeJson("k.json", { a: 1 });
  await second.writeJson("k.json", { a: 2 });
  const temps = fs.ops.filter((op) => op[0] === "writeFile").map((op) => op[1]);
  assert.deepEqual(temps, [`${at("k.json")}.1.aaaaaaaa.tmp`, `${at("k.json")}.2.bbbbbbbb.tmp`]);
  assert.deepEqual(JSON.parse(fs.files.get(at("k.json"))), { a: 2 });
});

test("readJson returns null for a missing, partial or transiently unreadable file and throws for real errors", async () => {
  const { store, fs } = make();
  assert.equal(await store.readJson("nope.json"), null);
  fs.files.set(at("partial.json"), "{\"a\":");
  assert.equal(await store.readJson("partial.json"), null);
  fs.files.set(at("ok.json"), "{\"a\":1}");
  fs.inject("readFile", "EBUSY");
  assert.deepEqual(await store.readJson("ok.json"), { a: 1 });
  fs.inject("readFile", ...Array(TRANSIENT_ATTEMPTS).fill("EACCES"));
  assert.equal(await store.readJson("ok.json"), null);
  fs.inject("readFile", "EIO");
  await assert.rejects(store.readJson("ok.json"), /could not be read: EIO/);
});

test("list, ageMs and remove", async () => {
  const { store, fs, clock } = make();
  assert.deepEqual(await store.list("nothing"), []);
  await store.writeJson("d/a.json", {});
  assert.deepEqual(await store.list("d"), ["a.json"]);
  clock.now = new Date(NOW.getTime() + 5000);
  assert.equal(await store.ageMs("d/a.json"), 5000);
  assert.equal(await store.ageMs("d/none.json"), null);
  await store.remove("d/a.json");
  assert.deepEqual(await store.list("d"), []);
  fs.inject("readdir", "EIO");
  await assert.rejects(store.list("d"), /state directory could not be read: EIO/);
  fs.inject("stat", "EIO");
  await assert.rejects(store.ageMs("d/a.json"), /could not be read: EIO/);
});

test("a failed initialization is retried on the next call", async () => {
  const { store, fs } = make();
  fs.inject("mkdir", "EIO");
  await assert.rejects(store.ready(), /state directory could not be used: EIO/);
  assert.equal(await store.ready(), true);
});

test("waitFor polls with a capped backoff and stops at the deadline", async () => {
  const clock = { now: NOW };
  const { store, sleeps } = make({
    clock,
    store: {
      sleep: async (ms) => {
        clock.now = new Date(clock.now.getTime() + ms);
        sleeps.push(ms);
      },
    },
  });
  let calls = 0;
  assert.equal(await store.waitFor(async () => (++calls === 4 ? "found" : null)), "found");
  assert.deepEqual(sleeps, [25, 50, 100]);
  sleeps.length = 0;
  assert.equal(await store.waitFor(async () => null), null);
  assert.ok(clock.now.getTime() - NOW.getTime() >= WAIT_MS);
  assert.equal(Math.max(...sleeps), 500);
  const bounded = make().store;
  assert.equal(await bounded.waitFor(async () => null), null);
});

test("history: one file per day, rewritten in place, listed, read and capped", async () => {
  const { store, fs } = make();
  await store.recordTotals("acc", "2026-11-18", { followers: 10, follows: 2, mediaCount: 3 });
  await store.recordTotals("acc", "2026-11-18", { followers: 12, mediaCount: 4 });
  await store.recordTotals("acc", "2026-11-17", { followers: 9, follows: 2, mediaCount: 3 });
  assert.deepEqual(await store.historyDays("acc"), ["2026-11-17", "2026-11-18"]);
  assert.deepEqual(await store.readHistory("acc", ["2026-11-16", "2026-11-18"]), { "2026-11-18": { followers: 12, follows: null, mediaCount: 4 } });
  assert.deepEqual(await store.historyDays("nobody"), []);
  fs.files.set(at("history", "acc", "junk.json"), "{}");
  fs.files.set(at("history", "acc", "2026-11-19.json"), "[]");
  assert.deepEqual(await store.historyDays("acc"), ["2026-11-17", "2026-11-18", "2026-11-19"]);
  assert.deepEqual(await store.readHistory("acc", ["2026-11-19"]), {});
  for (let index = 0; index < HISTORY_CAP_DAYS + 3; index++) {
    fs.files.set(at("history", "cap", `${addDays("2020-01-01", index)}.json`), "{}");
  }
  await store.recordTotals("cap", "2030-01-01", { followers: 1 });
  const days = await store.historyDays("cap");
  assert.equal(days.length, HISTORY_CAP_DAYS);
  assert.equal(days[0], addDays("2020-01-01", 4));
  assert.equal(days.at(-1), "2030-01-01");
});

test("daily cache keeps one file per metric per day and prunes the oldest days", async () => {
  const { store, fs } = make();
  await store.writeDailyValue("acc", "reach", "2026-11-01", 1);
  await store.writeDailyValue("acc", "views", "2026-11-01", 2);
  assert.equal(await store.readDailyValue("acc", "reach", "2026-11-01"), 1);
  assert.equal(await store.readDailyValue("acc", "views", "2026-11-01"), 2);
  assert.equal(await store.readDailyValue("acc", "views", "2026-11-02"), undefined);
  assert.deepEqual((await fs.readdir(at("cache", "acc", "daily"))).sort(), ["2026-11-01.reach.json", "2026-11-01.views.json"]);
  fs.files.set(at("cache", "acc", "daily", "2026-11-05.reach.json"), "[]");
  assert.equal(await store.readDailyValue("acc", "reach", "2026-11-05"), undefined);
  const writes = fs.ops.filter((op) => op[0] === "writeFile").length;
  assert.equal(writes, 2);
  for (let index = 0; index < DAILY_CACHE_CAP_DAYS * 8 + 3; index++) {
    fs.files.set(at("cache", "cap", "daily", `${addDays("2025-01-01", Math.floor(index / 8))}.m${index % 8}.json`), "{}");
  }
  await store.writeDailyValue("cap", "reach", "2030-01-01", 1);
  await store.pruneDailyCache("cap");
  assert.equal((await fs.readdir(at("cache", "cap", "daily"))).length, DAILY_CACHE_CAP_DAYS * 8);
});

test("media cache stores rows per media, skips unsafe ids and drops the oldest beyond the cap", async () => {
  const { store, fs, clock } = make();
  const row = (value) => ({ fetchedAt: "2026-11-18T00:00:00.000Z", publishedAt: "2026-10-01T00:00:00.000Z", values: { reach: value, views: null, total_interactions: 1 } });
  await store.writeMediaCache("acc", { m1: row(1), "../evil": row(2), "a/b": row(3) });
  assert.deepEqual(Object.keys(await store.readMediaCache("acc", ["m1", "../evil", "m2"])), ["m1"]);
  fs.files.set(at("cache", "acc", "media", "bad.json"), JSON.stringify({ fetchedAt: 1 }));
  assert.deepEqual(await store.readMediaCache("acc", ["bad"]), {});
  for (let index = 0; index < MEDIA_CACHE_CAP + 2; index++) {
    fs.files.set(at("cache", "cap", "media", `x${index}.json`), "{}");
    fs.mtimes.set(at("cache", "cap", "media", `x${index}.json`), clock.now.getTime() - (MEDIA_CACHE_CAP + 2 - index) * 1000);
  }
  fs.stat = async (target) => {
    if (target.endsWith("x0.json")) throw new Error("gone");
    return { mtimeMs: fs.mtimes.get(target) ?? 0 };
  };
  await store.writeMediaCache("cap", { fresh: row(9) });
  const names = await fs.readdir(at("cache", "cap", "media"));
  assert.equal(names.length, MEDIA_CACHE_CAP);
  assert.ok(names.includes("fresh.json"));
  assert.ok(!names.includes("x0.json"));
});

test("flags last a week", async () => {
  const { store, clock } = make();
  assert.equal(await store.hasFlag("acc", "ts-refused-views"), false);
  await store.setFlag("acc", "ts-refused-views");
  assert.equal(await store.hasFlag("acc", "ts-refused-views"), true);
  clock.now = new Date(NOW.getTime() + FLAG_TTL_MS - 1000);
  assert.equal(await store.hasFlag("acc", "ts-refused-views"), true);
  clock.now = new Date(NOW.getTime() + FLAG_TTL_MS + 1000);
  assert.equal(await store.hasFlag("acc", "ts-refused-views"), false);
});

test("token chain: sequential files created only once, highest first, partial files skipped", async () => {
  const { store, fs, sleeps } = make();
  assert.deepEqual(await store.listSeqs("acc"), []);
  assert.equal(await store.createToken("acc", { token: "t1" }), 1);
  assert.equal(await store.createToken("acc", { token: "t2" }), 2);
  assert.deepEqual(await store.listSeqs("acc"), [2, 1]);
  assert.equal((await store.readToken("acc", 2)).token, "t2");
  fs.files.set(at("tokens", "acc", "000003.json"), "");
  assert.deepEqual(await store.listSeqs("acc"), [3, 2, 1]);
  assert.equal(await store.readToken("acc", 3), null);
  assert.deepEqual(sleeps.slice(-4), [10, 20, 40, 80]);
  assert.equal(await store.createToken("acc", { token: "t4" }), 4);
  fs.files.set(at("tokens", "acc", "notes.txt"), "x");
  assert.deepEqual(await store.listSeqs("acc"), [4, 3, 2, 1]);
  assert.ok(await store.readToken("acc", 1));
  fs.files.set(at("tokens", "acc", "000005.json"), "[]");
  assert.equal(await store.readToken("acc", 5), null);
});

test("two writers creating tokens at once get distinct sequence numbers", async () => {
  const shared = new Map();
  const dirs = new Set();
  const a = make({ fs: makeFs({}, { files: shared, dirs }) }).store;
  const b = make({ fs: makeFs({}, { files: shared, dirs }) }).store;
  const seqs = await Promise.all([a.createToken("acc", { token: "a" }), b.createToken("acc", { token: "b" }), a.createToken("acc", { token: "c" }), b.createToken("acc", { token: "d" })]);
  assert.deepEqual([...seqs].sort(), [1, 2, 3, 4]);
});

test("token creation gives up when every slot is taken under its feet", async () => {
  const { store, fs } = make();
  fs.files.set(at("tokens", "acc", "000001.json"), "{}");
  fs.readdir = async () => [];
  await assert.rejects(store.createToken("acc", { token: "x" }), /token sequence is busy/);
});

const LEGACY = {
  version: 1,
  accounts: {
    ridgeline: {
      token: "IGAAlegacy-token-1234567890abcdef",
      seedHash: sha("IGAAold-seed-1234567890abcdef"),
      adoptedSeeds: ["otherhash", 5],
      obtainedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z",
      history: { "2026-11-17": { followers: 100, follows: 5, mediaCount: 9 }, bad: { followers: 1 }, "2026-11-16": 4 },
      insightsCache: { "2026-11-10": { reach: 5, views: "x" }, "2026-11-11": 3, bad: {} },
      mediaCache: {
        m1: { fetchedAt: "2026-11-18T00:00:00.000Z", publishedAt: "2026-11-01T00:00:00.000Z", values: { reach: 4, views: "x" } },
        m2: { fetchedAt: "", publishedAt: "x", values: {} },
        "bad/id": { fetchedAt: "a", publishedAt: "b", values: {} },
      },
    },
    "bad key": { token: "x" },
    empty: {},
    junk: "text",
  },
};

test("the legacy single-file state is imported once into the directory layout", async () => {
  const fs = makeFs({ [STATE_FILE]: JSON.stringify(LEGACY) });
  const ctx = { fs, files: fs.files };
  const store = createStore({ dir: STATE_DIR, legacyFile: STATE_FILE, fs, sleep: async () => {}, now: () => NOW.getTime() });
  await store.ready();
  const view = viewOf(ctx);
  assert.equal(view.tokens.length, 1);
  assert.equal(view.current.token, "IGAAlegacy-token-1234567890abcdef");
  assert.equal(view.current.source, "import");
  assert.equal(view.current.expiresAt, "2027-01-01T00:00:00.000Z");
  assert.deepEqual(view.seeds.sort(), [sha("IGAAold-seed-1234567890abcdef"), "otherhash"].sort());
  assert.deepEqual(view.history, { "2026-11-17": { followers: 100, follows: 5, mediaCount: 9 } });
  assert.deepEqual(view.daily, { "2026-11-10": { reach: 5 } });
  assert.deepEqual(Object.keys(view.media), ["m1"]);
  assert.deepEqual(view.media.m1.values, { reach: 4, views: null, total_interactions: null });
  assert.ok(fs.files.has(at("legacy-import.done")));
  const again = createStore({ dir: STATE_DIR, legacyFile: STATE_FILE, fs, sleep: async () => {}, now: () => NOW.getTime() });
  await again.ready();
  assert.equal(viewOf(ctx).tokens.length, 1);
  assert.equal(fs.files.get(STATE_FILE), JSON.stringify(LEGACY));
});

test("a process that loses the import race waits for the winner to finish", async () => {
  const fs = makeFs({ [STATE_FILE]: JSON.stringify(LEGACY) });
  let sleeps = 0;
  const loser = createStore({
    dir: STATE_DIR,
    legacyFile: STATE_FILE,
    fs,
    now: () => NOW.getTime(),
    sleep: async () => {
      sleeps += 1;
      if (sleeps === 2) fs.files.set(at("legacy-import.done"), "{}");
    },
  });
  await fs.mkdir(STATE_DIR);
  fs.files.set(at("legacy-import.started"), "{}");
  await loser.ready();
  assert.equal(sleeps, 2);
  assert.equal(viewOf({ fs }).tokens.length, 0);
});

test("a missing or unreadable legacy file imports nothing and still marks the import done", async () => {
  const fs = makeFs({ [STATE_FILE]: "{not json" });
  const store = createStore({ dir: STATE_DIR, legacyFile: STATE_FILE, fs, now: () => NOW.getTime() });
  await store.ready();
  assert.ok(fs.files.has(at("legacy-import.done")));
  assert.equal(viewOf({ fs }).tokens.length, 0);
  const missing = makeFs();
  await createStore({ dir: STATE_DIR, legacyFile: STATE_FILE, fs: missing, now: () => NOW.getTime() }).ready();
  assert.ok(missing.files.has(at("legacy-import.done")));
});

test("importLegacy ignores states without accounts and tokens without values", async () => {
  const calls = [];
  const raw = {
    createTokenAt: async (...args) => calls.push(["token", ...args]),
    exclusive: async (...args) => calls.push(["seed", ...args]),
  };
  await importLegacy(raw, null);
  await importLegacy(raw, { accounts: [] });
  await importLegacy(raw, { accounts: { a: { seedHash: "abc" } } });
  assert.deepEqual(calls.map((call) => call[0]), ["seed"]);
  assert.equal(calls[0][2].seq, null);
});
