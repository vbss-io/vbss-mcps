import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createStore } from "../src/store.js";
import { makeFs, STATE_DIR } from "./helpers.js";

function makeStore(fs = makeFs(), options = {}) {
  const sleeps = [];
  const store = createStore({ dir: STATE_DIR, fs, sleep: async (ms) => sleeps.push(ms), pid: 4242, ...options });
  return { store, fs, sleeps };
}

test("ensureRoot creates only the root directory and only when its parent exists", async () => {
  const { store, fs } = makeStore();
  await store.ensureRoot();
  assert.ok(fs.dirs.has(STATE_DIR));
  assert.deepEqual(fs.operations.filter((operation) => operation[0] === "mkdir"), [["mkdir", STATE_DIR, false]]);
  await store.ensureRoot();
  assert.equal(fs.operations.filter((operation) => operation[0] === "mkdir").length, 1);

  const orphan = createStore({ dir: "/data/a/b/state", fs: makeFs({}, { dirs: ["/", "/data"] }) });
  await assert.rejects(orphan.ensureRoot(), /state directory \/data\/a\/b\/state does not exist and its parent \/data\/a\/b does not exist either/);
});

test("ensureRoot tolerates a concurrent creator and raises other errors", async () => {
  const fs = makeFs();
  const realMkdir = fs.mkdir;
  fs.mkdir = async (dir, options) => {
    await realMkdir(dir, options);
    throw Object.assign(new Error("exists"), { code: "EEXIST" });
  };
  await makeStore(fs).store.ensureRoot();
  fs.dirs.delete(STATE_DIR);
  fs.mkdir = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  await assert.rejects(makeStore(fs).store.ensureRoot(), /denied/);
  fs.stat = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  await assert.rejects(makeStore(fs).store.ensureRoot(), /denied/);
});

test("createExclusive creates once, creates parents, and reports the loser", async () => {
  const { store, fs } = makeStore();
  assert.equal(await store.createExclusive("ledger/2026-11-18/a/slot-1", "first"), true);
  assert.equal(await store.createExclusive("ledger/2026-11-18/a/slot-1", "second"), false);
  assert.equal(fs.files.get(`${STATE_DIR}/ledger/2026-11-18/a/slot-1`), "first");
  assert.ok(fs.operations.some((operation) => operation[0] === "open" && operation[2] === "wx"));
  assert.equal(await store.createExclusive("marker"), true);
  assert.equal(fs.files.get(`${STATE_DIR}/marker`), "");
});

test("createExclusive keeps the file when writing its content fails and raises other open errors", async () => {
  const { store, fs } = makeStore();
  const realOpen = fs.open;
  fs.open = async (file, flag) => {
    const handle = await realOpen(file, flag);
    return {
      writeFile: async () => {
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      },
      close: handle.close,
    };
  };
  await assert.rejects(store.createExclusive("slot", "x"), /disk full/);
  assert.equal(fs.files.has(`${STATE_DIR}/slot`), true);
  assert.equal(await (async () => {
    fs.open = realOpen;
    return store.createExclusive("slot", "y");
  })(), false);
  fs.open = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  await assert.rejects(store.createExclusive("other"), /denied/);
});

test("exactly one of many concurrent creators wins", async () => {
  const { store } = makeStore();
  const outcomes = await Promise.all(Array.from({ length: 12 }, () => store.createExclusive("claims/a/2026-11-18", "x")));
  assert.equal(outcomes.filter(Boolean).length, 1);
});

test("readText and readJson handle missing, invalid and unreadable files", async () => {
  const { store, fs } = makeStore();
  assert.equal(await store.readText("missing"), null);
  assert.equal(await store.readJson("missing"), null);
  fs.files.set(`${STATE_DIR}/bad.json`, "{nope");
  assert.equal(await store.readJson("bad.json"), null);
  fs.files.set(`${STATE_DIR}/good.json`, '{"a":1}');
  assert.deepEqual(await store.readJson("good.json"), { a: 1 });
  fs.readFile = async () => {
    throw Object.assign(new Error("C:/secret/path"), { code: "EISDIR" });
  };
  await assert.rejects(store.readText("x"), (error) => {
    assert.equal(error.message, "cannot read state file: EISDIR");
    return true;
  });
  fs.readFile = async () => Promise.reject(new Error("x"));
  await assert.rejects(store.readText("x"), /cannot read state file: error/);
});

test("transient read errors are retried with backoff", async () => {
  const { store, fs, sleeps } = makeStore();
  fs.files.set(`${STATE_DIR}/a.json`, "{}");
  const realRead = fs.readFile;
  let failures = 2;
  fs.readFile = async (file, encoding) => {
    if (failures-- > 0) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return realRead(file, encoding);
  };
  assert.deepEqual(await store.readJson("a.json"), {});
  assert.deepEqual(sleeps, [25, 50]);
  fs.readFile = async () => {
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  };
  await assert.rejects(store.readText("a.json"), /cannot read state file: EBUSY/);
});

test("writeJson writes a unique temp file and renames it, cleaning up on failure", async () => {
  const { store, fs } = makeStore();
  await store.writeJson("history/a/2026-11-17.json", { n: 1 });
  await store.writeJson("history/a/2026-11-17.json", { n: 2 });
  const temps = fs.operations.filter((operation) => operation[0] === "write").map((operation) => operation[1]);
  assert.equal(new Set(temps).size, 2);
  assert.ok(temps.every((name) => /\.4242\.[0-9a-f]{8}\.tmp$/.test(name)));
  assert.deepEqual(JSON.parse(fs.files.get(`${STATE_DIR}/history/a/2026-11-17.json`)), { n: 2 });
  assert.deepEqual([...fs.files.keys()], [`${STATE_DIR}/history/a/2026-11-17.json`]);

  const realRename = fs.rename;
  let failures = 2;
  fs.rename = async (from, to) => {
    if (failures-- > 0) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return realRename(from, to);
  };
  await store.writeJson("x.json", { ok: true });
  assert.deepEqual(JSON.parse(fs.files.get(`${STATE_DIR}/x.json`)), { ok: true });

  fs.rename = async () => {
    throw Object.assign(new Error("disk"), { code: "ENOSPC" });
  };
  await assert.rejects(store.writeJson("y.json", {}), /disk/);
  assert.equal([...fs.files.keys()].some((name) => name.endsWith(".tmp")), false);
});

test("list hides temp files and tolerates a missing directory", async () => {
  const { store, fs } = makeStore();
  assert.deepEqual(await store.list("nothing"), []);
  await store.writeJson("a/one.json", {});
  fs.files.set(`${STATE_DIR}/a/two.json.1.abcd.tmp`, "");
  assert.deepEqual(await store.list("a"), ["one.json"]);
  assert.deepEqual(await store.list(""), ["a"]);
  fs.readdir = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  await assert.rejects(store.list("a"), /denied/);
});

test("unlink ignores missing files, removeTree removes recursively, mtimeMs reads stat", async () => {
  const { store, fs } = makeStore();
  await store.unlink("missing");
  await store.writeJson("t/a.json", {});
  await store.writeJson("t/sub/b.json", {});
  fs.mtimes.set(`${STATE_DIR}/t/a.json`, 1234);
  assert.equal(await store.mtimeMs("t/a.json"), 1234);
  assert.equal(await store.mtimeMs("t/none"), null);
  await store.unlink("t/a.json");
  assert.equal(fs.files.has(`${STATE_DIR}/t/a.json`), false);
  await store.removeTree("t");
  assert.equal(fs.files.has(`${STATE_DIR}/t/sub/b.json`), false);
  fs.unlink = async () => {
    throw Object.assign(new Error("denied"), { code: "EPERM" });
  };
  await assert.rejects(store.unlink("x"), /denied/);
});

test("createExclusive retries transient open errors a bounded number of times", async () => {
  const { store, fs, sleeps } = makeStore();
  const realOpen = fs.open;
  let failures = 2;
  fs.open = async (file, flag) => {
    if (failures-- > 0) throw Object.assign(new Error("locked"), { code: failures === 0 ? "EACCES" : "EPERM" });
    return realOpen(file, flag);
  };
  assert.equal(await store.createExclusive("slot", "x"), true);
  assert.deepEqual(sleeps, [25, 50]);
  assert.equal(fs.files.get(`${STATE_DIR}/slot`), "x");

  fs.open = async () => {
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  };
  sleeps.length = 0;
  await assert.rejects(store.createExclusive("other"), /busy/);
  assert.deepEqual(sleeps, [25, 50, 75]);

  fs.open = async () => {
    throw Object.assign(new Error("disk"), { code: "ENOSPC" });
  };
  sleeps.length = 0;
  await assert.rejects(store.createExclusive("third"), /disk/);
  assert.deepEqual(sleeps, []);
});

test("a trailing separator on the directory is ignored", async () => {
  const fs = makeFs();
  const store = createStore({ dir: `${STATE_DIR}/`, fs });
  await store.ensureRoot();
  await store.writeJson("a.json", {});
  assert.ok(fs.files.has(`${STATE_DIR}/a.json`));
});

test("real filesystem: one winner among concurrent creators, atomic writes, parent check", async () => {
  const base = path.join(import.meta.dirname, ".tmp-store");
  await fsPromises.mkdir(base, { recursive: true });
  const dir = await fsPromises.mkdtemp(path.join(base, "run-"));
  try {
    const root = path.join(dir, "state");
    const stores = Array.from({ length: 8 }, () => createStore({ dir: root, fs: fsPromises }));
    await Promise.all(stores.map((store) => store.ensureRoot()));
    const outcomes = await Promise.all(stores.map((store, index) => store.createExclusive("claims/a/2026-11-18", `p${index}`)));
    assert.equal(outcomes.filter(Boolean).length, 1);
    await Promise.all(stores.map((store, index) => store.writeJson("history/a/2026-11-17.json", { writer: index })));
    const stored = await stores[0].readJson("history/a/2026-11-17.json");
    assert.ok(Number.isInteger(stored.writer));
    assert.deepEqual(await stores[0].list("history/a"), ["2026-11-17.json"]);
    await assert.rejects(
      createStore({ dir: path.join(dir, "x", "y", "state"), fs: fsPromises }).ensureRoot(),
      /does not exist either/
    );
    assert.equal(await stores[0].mtimeMs("claims/a/2026-11-18") > 0, true);
    await stores[0].removeTree("claims");
    assert.deepEqual(await stores[0].list("claims"), []);
  } finally {
    await fsPromises.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
