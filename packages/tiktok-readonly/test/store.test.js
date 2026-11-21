import { test } from "node:test";
import assert from "node:assert/strict";
import { createStore, HISTORY_CAP_DAYS, ORPHAN_MS, seqName, TRANSIENT_ATTEMPTS, WAIT_MS } from "../src/store.js";
import { at, makeFs, NOW, row, STATE_DIR } from "./helpers.js";

function make(options = {}) {
  const clock = options.clock ?? { ms: NOW.getTime() };
  const fs = options.fs ?? makeFs({}, { clock });
  const sleeps = [];
  const store = createStore({
    dir: STATE_DIR,
    fs,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => clock.ms,
    random: () => "deadbeef",
    ...options.store,
  });
  return { store, fs, sleeps, clock };
}

test("seqName pads to six digits", () => {
  assert.equal(seqName(7), "000007");
});

test("exclusive creates a file once, builds directories one level at a time and reports a taken name", async () => {
  const { store, fs } = make();
  assert.equal(await store.exclusive("seeds/acc/abc", { n: 1 }), true);
  assert.equal(await store.exclusive("seeds/acc/abc", { n: 2 }), false);
  assert.deepEqual(JSON.parse(fs.files.get(at("seeds", "acc", "abc"))), { n: 1 });
  assert.deepEqual([...fs.dirs], [STATE_DIR, at("seeds"), at("seeds", "acc")]);
  assert.deepEqual(fs.ops.find((op) => op[0] === "open").slice(1), [at("seeds", "acc", "abc"), "wx"]);
  await store.exclusive("seeds/acc/def", {});
  assert.equal(fs.ops.filter((op) => op[0] === "mkdir").length, 3);
});

test("a missing parent of the state directory is reported instead of created, and the next call retries", async () => {
  const { store, fs } = make();
  fs.inject("mkdir", "ENOENT");
  await assert.rejects(store.exclusive("a/b", {}), /state directory could not be used: ENOENT/);
  assert.equal(await store.exclusive("a/b", {}), true);
});

test("exclusive retries EPERM, EBUSY and EACCES a bounded number of times, other errors fail at once", async () => {
  const { store, fs, sleeps } = make();
  fs.inject("open", "EPERM", "EBUSY", "EACCES");
  assert.equal(await store.exclusive("a/b", {}), true);
  assert.deepEqual(sleeps, [10, 20, 40]);
  const stuck = make();
  stuck.fs.inject("open", ...Array(TRANSIENT_ATTEMPTS).fill("EPERM"));
  await assert.rejects(stuck.store.exclusive("a/b", {}), /could not be created: EPERM/);
  assert.equal(stuck.fs.ops.filter((op) => op[0] === "open").length, TRANSIENT_ATTEMPTS);
  const other = make();
  other.fs.inject("open", "EIO");
  await assert.rejects(other.store.exclusive("a/b", {}), /could not be created: EIO/);
  assert.deepEqual(other.sleeps, []);
});

test("a failed write of an exclusive file frees the name again", async () => {
  const { store, fs } = make();
  fs.inject("handleWrite", "ENOSPC");
  await assert.rejects(store.exclusive("a/b", { x: 1 }), /could not be created: ENOSPC/);
  assert.ok(!fs.files.has(at("a", "b")));
  assert.equal(await store.exclusive("a/b", { x: 1 }), true);
});

test("writeJson writes a unique tmp file and renames it, retrying transient rename errors, and cleans up on failure", async () => {
  const { store, fs, sleeps } = make();
  fs.inject("rename", "EBUSY", "EPERM");
  await store.writeJson("history/acc/2026-11-18.json", { a: 1 });
  assert.deepEqual(sleeps, [10, 20]);
  assert.deepEqual(JSON.parse(fs.files.get(at("history", "acc", "2026-11-18.json"))), { a: 1 });
  assert.ok(![...fs.files.keys()].some((name) => name.endsWith(".tmp")));
  const tmp = fs.ops.find((op) => op[0] === "writeFile")[1];
  assert.match(tmp, new RegExp(`\\.${process.pid}\\.deadbeef\\.tmp$`));

  const failing = make();
  failing.fs.inject("rename", "EIO");
  await assert.rejects(failing.store.writeJson("a/b.json", {}), /could not be written: EIO/);
  assert.ok(![...failing.fs.files.keys()].some((name) => name.endsWith(".tmp")));
  const failingWrite = make();
  failingWrite.fs.inject("writeFile", "ENOSPC");
  await assert.rejects(failingWrite.store.writeJson("a/b.json", {}), /could not be written: ENOSPC/);
});

test("each writer gets its own tmp name", async () => {
  const first = make({ store: { pid: 11, random: () => "aaaaaaaa" } });
  const second = make({ store: { pid: 22, random: () => "bbbbbbbb" }, fs: first.fs, clock: first.clock });
  await first.store.writeJson("x/y.json", {});
  await second.store.writeJson("x/y.json", {});
  const tmps = first.fs.ops.filter((op) => op[0] === "writeFile").map((op) => op[1]);
  assert.equal(new Set(tmps).size, 2);
});

test("readJson returns null for a missing, partial or transiently unreadable file and throws for real errors", async () => {
  const { store, fs } = make();
  assert.equal(await store.readJson("a/b.json"), null);
  fs.files.set(at("a", "partial.json"), '{"x":');
  assert.equal(await store.readJson("a/partial.json"), null);
  fs.files.set(at("a", "ok.json"), '{"x":1}');
  fs.inject("readFile", "EBUSY");
  assert.deepEqual(await store.readJson("a/ok.json"), { x: 1 });
  fs.inject("readFile", ...Array(TRANSIENT_ATTEMPTS).fill("EACCES"));
  assert.equal(await store.readJson("a/ok.json"), null);
  fs.inject("readFile", "EIO");
  await assert.rejects(store.readJson("a/ok.json"), /could not be read: EIO/);
});

test("list, ageMs and remove", async () => {
  const { store, fs, clock } = make();
  assert.deepEqual(await store.list("nothing"), []);
  await store.exclusive("a/one", {});
  clock.ms += 5000;
  assert.deepEqual(await store.list("a"), ["one"]);
  assert.equal(await store.ageMs("a/one"), 5000);
  assert.equal(await store.ageMs("a/missing"), null);
  fs.inject("stat", "EIO");
  await assert.rejects(store.ageMs("a/one"), /could not be read: EIO/);
  fs.inject("readdir", "EIO");
  await assert.rejects(store.list("a"), /state directory could not be read: EIO/);
  await store.remove("a/one");
  assert.ok(!fs.files.has(at("a", "one")));
  await store.remove("a/one");
});

test("waitFor polls with a capped backoff, returns a value and stops at the deadline", async () => {
  const { store, sleeps, clock } = make();
  let calls = 0;
  assert.equal(await store.waitFor(async () => (++calls === 4 ? "found" : null)), "found");
  assert.deepEqual(sleeps, [25, 50, 100]);
  const slow = make();
  const result = await slow.store.waitFor(async () => {
    slow.clock.ms += 6000;
    return null;
  });
  assert.equal(result, null);
  assert.ok(slow.clock.ms - NOW.getTime() >= WAIT_MS);
  assert.ok(slow.sleeps.every((ms) => ms <= 500));
  const bounded = make();
  assert.equal(await bounded.store.waitFor(async () => null, 10 * 60000), null);
  assert.equal(bounded.sleeps.length, 400);
  assert.ok(clock.ms > 0);
});

test("history keeps one file per day, skips unchanged totals, lists days, reads rows and caps the days", async () => {
  const { store, fs } = make();
  assert.equal(await store.recordTotals("acc", "2026-11-18", { followers: 1, likes: 2, videos: 3 }), true);
  assert.equal(await store.recordTotals("acc", "2026-11-18", { followers: 1, likes: 2, videos: 3 }), false);
  assert.equal(fs.ops.filter((op) => op[0] === "rename").length, 1);
  assert.equal(await store.recordTotals("acc", "2026-11-18", { followers: 9, likes: 2, videos: 3 }), true);
  await store.recordTotals("acc", "2026-11-17", { followers: 1 });
  fs.files.set(at("history", "acc", "junk.txt"), "x");
  fs.files.set(at("history", "acc", "2026-11-16.json"), "[1]");
  assert.deepEqual(await store.historyDays("acc"), ["2026-11-16", "2026-11-17", "2026-11-18"]);
  assert.deepEqual(await store.readHistory("acc", ["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]), {
    "2026-11-17": { followers: 1, likes: null, videos: null },
    "2026-11-18": { followers: 9, likes: 2, videos: 3 },
  });
  assert.deepEqual(await store.historyDays("nobody"), []);

  const big = make();
  for (let index = 0; index < HISTORY_CAP_DAYS; index++) {
    const day = new Date(Date.UTC(2020, 0, 1 + index)).toISOString().slice(0, 10);
    big.fs.files.set(at("history", "acc", `${day}.json`), "{}");
  }
  await big.store.recordTotals("acc", "2026-11-18", { followers: 1, likes: 1, videos: 1 });
  const days = await big.store.historyDays("acc");
  assert.equal(days.length, HISTORY_CAP_DAYS);
  assert.ok(!days.includes("2020-01-01") && days.includes("2026-11-18"));
});

test("token chain: sequential files created only once, highest first, partial files skipped by readToken", async () => {
  const { store, fs, sleeps } = make();
  assert.deepEqual(await store.listSeqs("acc"), []);
  assert.equal(await store.createToken("acc", row()), 1);
  assert.equal(await store.createToken("acc", row({ refreshToken: "rft.two-two-two-two" })), 2);
  assert.deepEqual(await store.listSeqs("acc"), [2, 1]);
  assert.equal((await store.readToken("acc", 2)).refreshToken, "rft.two-two-two-two");
  fs.files.set(at("tokens", "acc", "000003.json"), '{"refreshToken":');
  assert.equal(await store.readToken("acc", 3), null);
  assert.deepEqual(sleeps, [10, 20, 40]);
  sleeps.length = 0;
  assert.deepEqual(await store.inspectToken("acc", 3), { status: "pending" });
  fs.mtimes.set(at("tokens", "acc", "000003.json"), make().clock.ms - 30001);
  assert.deepEqual(await store.inspectToken("acc", 3), { status: "damaged" });
  fs.files.set(at("tokens", "acc", "000003.json"), "[]");
  fs.mtimes.set(at("tokens", "acc", "000003.json"), make().clock.ms);
  assert.deepEqual(await store.inspectToken("acc", 3), { status: "damaged" });
  fs.files.set(at("tokens", "acc", "000003.json"), "");
  assert.deepEqual(await store.inspectToken("acc", 3), { status: "pending" });
  fs.inject("readFile", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM");
  assert.deepEqual(await store.inspectToken("acc", 3), { status: "pending" });
  assert.deepEqual(await store.inspectToken("acc", 8), { status: "missing" });
  assert.equal((await store.inspectToken("acc", 2)).status, "ok");
  assert.equal(await store.readToken("acc", 3), null);
  sleeps.length = 0;
  assert.equal(await store.readToken("acc", 9), null);
  fs.files.set(at("tokens", "acc", "notatoken.json"), "{}");
  assert.deepEqual(await store.listSeqs("acc"), [3, 2, 1]);
});

test("two writers creating tokens at once get distinct sequence numbers, and a busy sequence gives up", async () => {
  const shared = { files: new Map(), dirs: new Set() };
  const a = make({ fs: makeFs({}, shared) });
  const b = make({ fs: makeFs({}, shared) });
  const seqs = await Promise.all([a.store.createToken("acc", row()), b.store.createToken("acc", row()), a.store.createToken("acc", row())]);
  assert.deepEqual([...seqs].sort(), [1, 2, 3]);
  const stuck = make();
  await stuck.store.createToken("acc", row());
  stuck.fs.readdir = async () => [];
  await assert.rejects(stuck.store.createToken("acc", row()), /token sequence is busy/);
});

test("createTokenAt refuses a taken seq, replaces an old unreadable file, and keeps young or valid ones", async () => {
  const { store, fs, clock } = make();
  assert.equal(await store.createTokenAt("acc", 2, row()), true);
  assert.equal(await store.createTokenAt("acc", 2, row()), false);
  const target = at("tokens", "acc", "000005.json");
  fs.files.set(target, "");
  fs.mtimes.set(target, clock.ms);
  assert.equal(await store.createTokenAt("acc", 5, row()), false);
  clock.ms += ORPHAN_MS + 1;
  assert.equal(await store.createTokenAt("acc", 5, row()), true);
  assert.equal((await store.readToken("acc", 5)).refreshToken, row().refreshToken);
  assert.equal(await store.createTokenAt("acc", 5, row({ refreshToken: "rft.other-other-other" })), false);
  assert.equal((await store.readToken("acc", 5)).refreshToken, row().refreshToken);
});
