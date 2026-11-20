import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createStore } from "../src/store.js";
import { makeFs, STATE_FILE } from "./helpers.js";

test("a missing state file starts empty and saves atomically", async () => {
  const fs = makeFs();
  const store = createStore({ file: STATE_FILE, fs });
  const project = await store.project("a");
  assert.deepEqual(project.ledger, { day: null, count: 0 });
  project.ledger = { day: "2026-11-18", count: 2 };
  await store.save();
  assert.deepEqual(fs.operations.map((operation) => operation[0]), ["mkdir", "write", "rename"]);
  assert.deepEqual(fs.operations[1], ["write", `${STATE_FILE}.tmp`]);
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).projects.a.ledger.count, 2);
  assert.equal(fs.files.has(`${STATE_FILE}.tmp`), false);
});

test("an existing state file is normalized on load", async () => {
  const fs = makeFs({
    [STATE_FILE]: JSON.stringify({
      projects: {
        a: { ledger: { day: "2026-11-18", count: 3 }, lastCollectedDay: "2026-11-18", history: { "2026-11-17": { totals: {} } } },
        b: { ledger: { day: 5, count: -1 }, history: "nope", cache: null, lastAttempt: "x" },
        c: null,
      },
    }),
  });
  const store = createStore({ file: STATE_FILE, fs });
  const a = await store.project("a");
  assert.equal(a.ledger.count, 3);
  assert.equal(a.lastCollectedDay, "2026-11-18");
  assert.ok(a.history["2026-11-17"]);
  const b = await store.project("b");
  assert.deepEqual(b, { ledger: { day: null, count: 0 }, lastCollectedDay: null, lastAttempt: null, history: {}, cache: {} });
  assert.deepEqual((await store.project("c")).history, {});
  assert.deepEqual((await store.project("d")).history, {});
});

test("a state file without projects loads empty", async () => {
  const store = createStore({ file: STATE_FILE, fs: makeFs({ [STATE_FILE]: "{}" }) });
  assert.deepEqual((await store.project("a")).history, {});
});

test("corrupt state is refused instead of overwritten", async () => {
  const fs = makeFs({ [STATE_FILE]: "{not json" });
  const store = createStore({ file: STATE_FILE, fs });
  await assert.rejects(store.project("a"), /not valid JSON/);
  assert.equal(fs.files.get(STATE_FILE), "{not json");
});

test("unexpected read errors do not leak details", async () => {
  const fs = {
    readFile: async () => {
      const error = new Error("C:/secret/path");
      error.code = "EACCES";
      throw error;
    },
  };
  await assert.rejects(createStore({ file: STATE_FILE, fs }).project("a"), (error) => {
    assert.equal(error.message, "cannot read state file: EACCES");
    return true;
  });
  const noCode = { readFile: async () => Promise.reject(new Error("x")) };
  await assert.rejects(createStore({ file: STATE_FILE, fs: noCode }).project("a"), /cannot read state file: error/);
});

test("exclusive serializes tasks and survives failures", async () => {
  const store = createStore({ file: STATE_FILE, fs: makeFs() });
  const order = [];
  const first = store.exclusive(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    order.push("first");
  });
  const failing = store.exclusive(async () => {
    order.push("failing");
    throw new Error("boom");
  });
  const last = store.exclusive(async () => {
    order.push("last");
  });
  await first;
  await assert.rejects(failing, /boom/);
  await last;
  assert.deepEqual(order, ["first", "failing", "last"]);
});

test("a transient rename failure is retried, a permanent one is raised", async () => {
  const fs = makeFs();
  const realRename = fs.rename;
  let failures = 2;
  fs.rename = async (from, to) => {
    if (failures-- > 0) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return realRename(from, to);
  };
  const store = createStore({ file: STATE_FILE, fs });
  await store.project("a");
  await store.save();
  assert.ok(fs.files.has(STATE_FILE));
  fs.rename = async () => {
    throw Object.assign(new Error("locked"), { code: "EPERM" });
  };
  await assert.rejects(store.save(), /locked/);
  fs.rename = async () => {
    throw Object.assign(new Error("disk"), { code: "ENOSPC" });
  };
  await assert.rejects(store.save(), /disk/);
});

test("round trip through the real filesystem in a temp directory", async () => {
  const base = path.join(import.meta.dirname, ".tmp-store");
  await fsPromises.mkdir(base, { recursive: true });
  const dir = await fsPromises.mkdtemp(path.join(base, "run-"));
  try {
    const file = path.join(dir, "nested", "state.json");
    const store = createStore({ file, fs: fsPromises });
    const project = await store.project("a");
    project.lastCollectedDay = "2026-11-18";
    await store.save();
    const reloaded = createStore({ file, fs: fsPromises });
    assert.equal((await reloaded.project("a")).lastCollectedDay, "2026-11-18");
  } finally {
    await fsPromises.rm(base, { recursive: true, force: true });
  }
});
