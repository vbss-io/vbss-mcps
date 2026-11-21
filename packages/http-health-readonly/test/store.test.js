import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createStore } from "../src/store.js";
import { tempBase } from "./helpers.js";

const noSleep = async () => {};

test("ensureRoot creates only the root and refuses when the parent is missing", async () => {
  const temp = tempBase("store-root");
  try {
    const store = createStore({ dir: temp.dir, fs: fsPromises, sleep: noSleep });
    await store.ensureRoot();
    assert.ok(fs.statSync(temp.dir).isDirectory());
    await store.ensureRoot();
    const orphan = createStore({ dir: path.join(temp.base, "missing", "deep", "state"), fs: fsPromises });
    await assert.rejects(orphan.ensureRoot(), /does not exist and its parent .* does not exist either/);
    assert.ok(!fs.existsSync(path.join(temp.base, "missing")));
  } finally {
    temp.cleanup();
  }
});

test("ensureRoot tolerates a concurrent creator and raises other errors", async () => {
  const concurrent = createStore({
    dir: "/s/state",
    fs: {
      stat: async (target) => {
        if (target === "/s") return {};
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
      mkdir: async () => {
        throw Object.assign(new Error("exists"), { code: "EEXIST" });
      },
    },
  });
  await concurrent.ensureRoot();
  const denied = createStore({
    dir: "/s/state",
    fs: {
      stat: async (target) => {
        if (target === "/s") return {};
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
      mkdir: async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
    },
  });
  await assert.rejects(denied.ensureRoot(), /denied/);
  const broken = createStore({
    dir: "/s/state",
    fs: {
      stat: async () => {
        throw Object.assign(new Error("io"), { code: "EIO" });
      },
    },
  });
  await assert.rejects(broken.ensureRoot(), /io/);
});

test("createExclusive creates once, creates parents and reports the loser", async () => {
  const temp = tempBase("store-excl");
  try {
    const store = createStore({ dir: temp.dir, fs: fsPromises, sleep: noSleep });
    await store.ensureRoot();
    assert.equal(await store.createExclusive("checks/a/2026-11-18/x.json", '{"n":1}'), true);
    assert.equal(await store.createExclusive("checks/a/2026-11-18/x.json", '{"n":2}'), false);
    assert.deepEqual(await store.readJson("checks/a/2026-11-18/x.json"), { n: 1 });
    assert.deepEqual(await store.list("checks/a/2026-11-18"), ["x.json"]);
  } finally {
    temp.cleanup();
  }
});

test("readJson returns null for missing or corrupt files and throws a coded error otherwise", async () => {
  const temp = tempBase("store-read");
  try {
    const store = createStore({ dir: temp.dir, fs: fsPromises, sleep: noSleep });
    await store.ensureRoot();
    assert.equal(await store.readJson("nope.json"), null);
    fs.writeFileSync(path.join(temp.dir, "bad.json"), "{not json");
    assert.equal(await store.readJson("bad.json"), null);
    fs.mkdirSync(path.join(temp.dir, "dir.json"));
    await assert.rejects(store.readJson("dir.json"), /cannot read state file: EISDIR/);
  } finally {
    temp.cleanup();
  }
});

test("list returns an empty array for a missing directory and rethrows other errors", async () => {
  const temp = tempBase("store-list");
  try {
    const store = createStore({ dir: temp.dir, fs: fsPromises, sleep: noSleep });
    await store.ensureRoot();
    assert.deepEqual(await store.list("absent"), []);
    fs.writeFileSync(path.join(temp.dir, "file"), "x");
    await assert.rejects(store.list("file"), /ENOTDIR/);
  } finally {
    temp.cleanup();
  }
});

test("removeTree deletes a folder recursively", async () => {
  const temp = tempBase("store-rm");
  try {
    const store = createStore({ dir: temp.dir, fs: fsPromises, sleep: noSleep });
    await store.ensureRoot();
    await store.createExclusive("a/b/c.json", "{}");
    await store.removeTree("a");
    assert.deepEqual(await store.list("a"), []);
  } finally {
    temp.cleanup();
  }
});

test("transient EPERM errors are retried with backoff and then surfaced", async () => {
  const sleeps = [];
  let opens = 0;
  const flaky = createStore({
    dir: "/s",
    sleep: async (ms) => sleeps.push(ms),
    fs: {
      mkdir: async () => {},
      open: async () => {
        opens += 1;
        if (opens < 3) throw Object.assign(new Error("busy"), { code: "EPERM" });
        return { writeFile: async () => {}, close: async () => {} };
      },
    },
  });
  assert.equal(await flaky.createExclusive("a/b", "x"), true);
  assert.deepEqual(sleeps, [25, 50]);

  const stuck = createStore({
    dir: "/s",
    sleep: noSleep,
    fs: {
      mkdir: async () => {},
      open: async () => {
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
    },
  });
  await assert.rejects(stuck.createExclusive("a/b", "x"), /busy/);

  const unreadable = createStore({
    dir: "/s",
    sleep: noSleep,
    fs: {
      readFile: async () => {
        throw Object.assign(new Error("busy"), { code: "EACCES" });
      },
    },
  });
  await assert.rejects(unreadable.readJson("a"), /cannot read state file: EACCES/);
  const noCode = createStore({
    dir: "/s",
    fs: {
      readFile: async () => {
        throw new Error("odd");
      },
    },
  });
  await assert.rejects(noCode.readJson("a"), /cannot read state file: error/);
});

test("a failing write is closed and rethrown", async () => {
  let closed = false;
  const store = createStore({
    dir: "/s",
    fs: {
      mkdir: async () => {},
      open: async () => ({
        writeFile: async () => {
          throw new Error("disk full");
        },
        close: async () => {
          closed = true;
        },
      }),
    },
  });
  await assert.rejects(store.createExclusive("a/b", "x"), /disk full/);
  assert.equal(closed, true);
});
