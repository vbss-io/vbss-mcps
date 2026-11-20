import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { createStore, projectOf } from "../src/store.js";
import { makeClock, makeFs, STATE_FILE } from "./helpers.js";

const LOCK_FILE = `${STATE_FILE}.lock`;

function makeStore(fs, overrides = {}) {
  const clock = overrides.clock ?? makeClock();
  const sleeps = [];
  const store = createStore({
    file: STATE_FILE,
    fs,
    now: clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.advanceHours(ms / 3600000);
    },
    pid: 4242,
    ...overrides.options,
  });
  return { store, clock, sleeps };
}

test("a missing state file starts empty and is written atomically under the lock", async () => {
  const fs = makeFs();
  const { store } = makeStore(fs);
  await store.update((state) => {
    projectOf(state, "a").ledger = { day: "2026-11-18", count: 2 };
  });
  const kinds = fs.operations.map((operation) => operation[0]);
  assert.deepEqual(kinds, ["open", "write", "rename", "unlink"]);
  assert.deepEqual(fs.operations[0], ["open", LOCK_FILE, "wx"]);
  assert.match(fs.operations[1][1], /^\/state\/clarity\.json\.4242\.[0-9a-f]{8}\.tmp$/);
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).projects.a.ledger.count, 2);
  assert.deepEqual([...fs.files.keys()], [STATE_FILE]);
});

test("nothing is written when the task changes nothing", async () => {
  const fs = makeFs();
  const { store } = makeStore(fs);
  assert.equal(await store.update(() => "value"), "value");
  assert.equal(fs.files.has(STATE_FILE), false);
  assert.equal(fs.operations.some((operation) => operation[0] === "write"), false);
});

test("every update re-reads the file so other processes changes are never overwritten", async () => {
  const fs = makeFs();
  const first = makeStore(fs).store;
  const second = makeStore(fs).store;
  await first.update((state) => {
    projectOf(state, "a").lastCollectedDay = "2026-11-18";
  });
  await second.update((state) => {
    projectOf(state, "a").ledger = { day: "2026-11-18", count: 1 };
    projectOf(state, "b").lastCollectedDay = "2026-11-17";
  });
  await first.update((state) => {
    projectOf(state, "a").history["2026-11-17"] = { totals: {} };
  });
  const saved = JSON.parse(fs.files.get(STATE_FILE)).projects;
  assert.equal(saved.a.lastCollectedDay, "2026-11-18");
  assert.equal(saved.a.ledger.count, 1);
  assert.ok(saved.a.history["2026-11-17"]);
  assert.equal(saved.b.lastCollectedDay, "2026-11-17");
  assert.equal((await first.read()).projects.b.lastCollectedDay, "2026-11-17");
});

test("a failing task writes nothing and still releases the lock", async () => {
  const fs = makeFs();
  const { store } = makeStore(fs);
  await assert.rejects(
    store.update((state) => {
      projectOf(state, "a").ledger.count = 9;
      throw new Error("boom");
    }),
    /boom/
  );
  assert.equal(fs.files.has(STATE_FILE), false);
  assert.equal(fs.files.has(LOCK_FILE), false);
});

test("an existing state file is normalized on load", async () => {
  const fs = makeFs({
    [STATE_FILE]: JSON.stringify({
      projects: {
        a: { ledger: { day: "2026-11-18", count: 3 }, lastCollectedDay: "2026-11-18", collection: { day: "2026-11-18" }, history: { "2026-11-17": { totals: {} } } },
        b: { ledger: { day: 5, count: -1 }, history: "nope", cache: null, lastAttempt: "x", collection: 3 },
        c: null,
      },
    }),
  });
  const state = await makeStore(fs).store.read();
  const a = projectOf(state, "a");
  assert.equal(a.ledger.count, 3);
  assert.equal(a.lastCollectedDay, "2026-11-18");
  assert.equal(a.collection.day, "2026-11-18");
  assert.ok(a.history["2026-11-17"]);
  assert.deepEqual(projectOf(state, "b"), {
    ledger: { day: null, count: 0 },
    lastCollectedDay: null,
    collection: null,
    failures: null,
    lastAttempt: null,
    history: {},
    cache: {},
  });
  assert.deepEqual(projectOf(state, "c").history, {});
  assert.deepEqual(projectOf(state, "d").history, {});
});

test("a state file without projects loads empty", async () => {
  const state = await makeStore(makeFs({ [STATE_FILE]: "{}" })).store.read();
  assert.deepEqual(projectOf(state, "a").history, {});
});

test("corrupt state is refused instead of overwritten", async () => {
  const fs = makeFs({ [STATE_FILE]: "{not json" });
  const { store } = makeStore(fs);
  await assert.rejects(store.read(), /not valid JSON/);
  await assert.rejects(store.update((state) => projectOf(state, "a")), /not valid JSON/);
  assert.equal(fs.files.get(STATE_FILE), "{not json");
  assert.equal(fs.files.has(LOCK_FILE), false);
});

test("unexpected read errors do not leak details", async () => {
  const fs = makeFs();
  fs.readFile = async () => {
    throw Object.assign(new Error("C:/secret/path"), { code: "EISDIR" });
  };
  await assert.rejects(makeStore(fs).store.read(), (error) => {
    assert.equal(error.message, "cannot read state file: EISDIR");
    return true;
  });
  fs.readFile = async () => Promise.reject(new Error("x"));
  await assert.rejects(makeStore(fs).store.read(), /cannot read state file: error/);
});

test("transient read and rename failures are retried, permanent ones are raised", async () => {
  const fs = makeFs({ [STATE_FILE]: "{}" });
  const realRead = fs.readFile;
  const realRename = fs.rename;
  let readFailures = 2;
  fs.readFile = async (file, encoding) => {
    if (file === STATE_FILE && readFailures-- > 0) throw Object.assign(new Error("locked"), { code: "EBUSY" });
    return realRead(file, encoding);
  };
  let renameFailures = 2;
  fs.rename = async (from, to) => {
    if (renameFailures-- > 0) throw Object.assign(new Error("locked"), { code: "EPERM" });
    return realRename(from, to);
  };
  const { store, sleeps } = makeStore(fs);
  await store.update((state) => {
    projectOf(state, "a").lastCollectedDay = "2026-11-18";
  });
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).projects.a.lastCollectedDay, "2026-11-18");
  assert.equal(sleeps.length, 4);
  fs.rename = async () => {
    throw Object.assign(new Error("locked"), { code: "EPERM" });
  };
  await assert.rejects(
    store.update((state) => {
      projectOf(state, "a").lastCollectedDay = "2026-11-19";
    }),
    /locked/
  );
  assert.equal(fs.files.has(LOCK_FILE), false);
  fs.rename = async () => {
    throw Object.assign(new Error("disk"), { code: "ENOSPC" });
  };
  await assert.rejects(
    store.update((state) => {
      projectOf(state, "a").lastCollectedDay = "2026-11-20";
    }),
    /disk/
  );
});

test("a held lock is waited for with growing backoff and then acquired", async () => {
  const fs = makeFs();
  const clock = makeClock();
  const { store, sleeps } = makeStore(fs, { clock });
  fs.files.set(LOCK_FILE, JSON.stringify({ pid: 1, at: clock.now().toISOString(), token: "other" }));
  let polls = 0;
  const realRead = fs.readFile;
  fs.readFile = async (file, encoding) => {
    if (file === LOCK_FILE && ++polls === 4) fs.files.delete(LOCK_FILE);
    return realRead(file, encoding);
  };
  await store.update((state) => {
    projectOf(state, "a").lastCollectedDay = "x";
  });
  assert.deepEqual(sleeps, [20, 40, 80]);
  assert.equal(fs.files.has(LOCK_FILE), false);
});

test("the backoff is capped", async () => {
  const fs = makeFs();
  const clock = makeClock();
  const { store, sleeps } = makeStore(fs, { clock });
  fs.files.set(LOCK_FILE, JSON.stringify({ pid: 1, at: clock.now().toISOString(), token: "other" }));
  await assert.rejects(store.update(() => null), /timed out waiting for the state lock/);
  assert.ok(Math.max(...sleeps) === 250);
  assert.ok(sleeps.reduce((sum, ms) => sum + ms, 0) >= 10000);
  assert.ok(fs.files.has(LOCK_FILE));
});

test("a lock older than 60 s is taken over, a younger one is not", async () => {
  const fs = makeFs();
  const clock = makeClock();
  const { store } = makeStore(fs, { clock });
  const stale = new Date(clock.now().getTime() - 61000).toISOString();
  fs.files.set(LOCK_FILE, JSON.stringify({ pid: 99, at: stale, token: "dead" }));
  await store.update((state) => {
    projectOf(state, "a").lastCollectedDay = "took-over";
  });
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).projects.a.lastCollectedDay, "took-over");
  assert.equal(fs.files.has(LOCK_FILE), false);
  const young = new Date(clock.now().getTime() - 59000).toISOString();
  fs.files.set(LOCK_FILE, JSON.stringify({ pid: 99, at: young, token: "alive" }));
  const quick = makeStore(fs, { clock, options: { lockTimeoutMs: 100 } }).store;
  await assert.rejects(quick.update(() => null), /timed out/);
  assert.equal(JSON.parse(fs.files.get(LOCK_FILE)).token, "alive");
});

test("a lock with unreadable content falls back to the file modification time", async () => {
  const fs = makeFs();
  const clock = makeClock();
  const { store } = makeStore(fs, { clock });
  fs.files.set(LOCK_FILE, "");
  fs.mtimes.set(LOCK_FILE, clock.now().getTime() - 120000);
  await store.update((state) => {
    projectOf(state, "a").lastCollectedDay = "ok";
  });
  assert.equal(fs.files.has(LOCK_FILE), false);
  fs.files.set(LOCK_FILE, "garbage");
  fs.mtimes.set(LOCK_FILE, clock.now().getTime() - 1000);
  const quick = makeStore(fs, { clock, options: { lockTimeoutMs: 100 } }).store;
  await assert.rejects(quick.update(() => null), /timed out/);
});

test("a live lock that replaced the stale one while parking is restored", async () => {
  const fs = makeFs();
  const clock = makeClock();
  const old = new Date(clock.now().getTime() - 120000).toISOString();
  fs.files.set(LOCK_FILE, JSON.stringify({ at: old, token: "one" }));
  const fresh = JSON.stringify({ at: clock.now().toISOString(), token: "fresh" });
  const realRename = fs.rename;
  fs.rename = async (from, to) => {
    if (from === LOCK_FILE && fs.files.get(LOCK_FILE).includes('"one"')) fs.files.set(LOCK_FILE, fresh);
    return realRename(from, to);
  };
  const { store } = makeStore(fs, { clock, options: { lockTimeoutMs: 100 } });
  await assert.rejects(store.update(() => null), /timed out/);
  assert.equal(fs.files.get(LOCK_FILE), fresh);
  assert.deepEqual([...fs.files.keys()].filter((name) => name.includes(".stale.")), []);
});

test("takeover renames the stale lock to a unique name and only one contender wins", async () => {
  const fs = makeFs();
  const clock = makeClock();
  const old = new Date(clock.now().getTime() - 120000).toISOString();
  fs.files.set(LOCK_FILE, JSON.stringify({ at: old, token: "one" }));
  const first = makeStore(fs, { clock, options: { pid: 1 } }).store;
  const second = makeStore(fs, { clock, options: { pid: 2 } }).store;
  await Promise.all([
    first.update((state) => {
      projectOf(state, "a").history.first = {};
    }),
    second.update((state) => {
      projectOf(state, "a").history.second = {};
    }),
  ]);
  const parked = fs.operations.filter((operation) => operation[0] === "rename" && operation[1] === LOCK_FILE);
  assert.ok(parked.length >= 1);
  assert.match(parked[0][2], /^\/state\/clarity\.json\.lock\.stale\.[12]\.[0-9a-f]{8}$/);
  assert.deepEqual(Object.keys(JSON.parse(fs.files.get(STATE_FILE)).projects.a.history).sort(), ["first", "second"]);
  assert.deepEqual([...fs.files.keys()], [STATE_FILE]);
});

test("losing the takeover race, an unlinkable parked file or an unreadable one do not break acquisition", async () => {
  const fs = makeFs();
  const clock = makeClock();
  const old = new Date(clock.now().getTime() - 120000).toISOString();
  fs.files.set(LOCK_FILE, JSON.stringify({ at: old, token: "one" }));
  const realRename = fs.rename;
  fs.rename = async (from, to) => {
    if (from === LOCK_FILE) {
      fs.files.delete(LOCK_FILE);
      fs.rename = realRename;
    }
    return realRename(from, to);
  };
  const { store } = makeStore(fs, { clock });
  await store.update((state) => {
    projectOf(state, "a").lastCollectedDay = "won-by-other";
  });
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).projects.a.lastCollectedDay, "won-by-other");

  fs.files.set(LOCK_FILE, JSON.stringify({ at: old, token: "two" }));
  const realUnlink = fs.unlink;
  const realRead = fs.readFile;
  fs.unlink = async (file) => {
    if (file.includes(".stale.")) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return realUnlink(file);
  };
  fs.readFile = async (file, encoding) => {
    if (file.includes(".stale.")) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return realRead(file, encoding);
  };
  await store.update((state) => {
    projectOf(state, "a").lastCollectedDay = "with-leftovers";
  });
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).projects.a.lastCollectedDay, "with-leftovers");
});

test("a rename that fails for another reason leaves the lock alone", async () => {
  const fs = makeFs();
  const clock = makeClock();
  const old = new Date(clock.now().getTime() - 120000).toISOString();
  fs.files.set(LOCK_FILE, JSON.stringify({ at: old, token: "one" }));
  const realRename = fs.rename;
  fs.rename = async (from, to) => {
    if (from === LOCK_FILE) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return realRename(from, to);
  };
  const { store } = makeStore(fs, { clock, options: { lockTimeoutMs: 100 } });
  await assert.rejects(store.update(() => null), /timed out/);
  assert.ok(fs.files.has(LOCK_FILE));
});

test("a lock with garbage content that disappears while checking its age is simply retried", async () => {
  const fs = makeFs();
  fs.files.set(LOCK_FILE, "garbage");
  fs.stat = async (target) => {
    if (target === LOCK_FILE) {
      fs.files.delete(LOCK_FILE);
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return { mtimeMs: 0 };
  };
  const { store } = makeStore(fs);
  await store.update((state) => {
    projectOf(state, "a").lastCollectedDay = "ok";
  });
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).projects.a.lastCollectedDay, "ok");
  fs.files.set(LOCK_FILE, "garbage");
  fs.stat = async (target) => {
    if (target === LOCK_FILE) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return { mtimeMs: 0 };
  };
  await assert.rejects(makeStore(fs, { options: { lockTimeoutMs: 100 } }).store.update(() => null), /timed out/);
});

test("a write whose lock was lost is aborted and the whole transaction retried", async () => {
  const fs = makeFs();
  const { store } = makeStore(fs);
  let runs = 0;
  const result = await store.update((state) => {
    runs += 1;
    if (runs === 1) fs.files.delete(LOCK_FILE);
    projectOf(state, "a").ledger = { day: "2026-11-18", count: runs };
    return runs;
  });
  assert.equal(result, 2);
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).projects.a.ledger.count, 2);
  assert.deepEqual([...fs.files.keys()], [STATE_FILE]);
  assert.equal(fs.operations.filter((operation) => operation[0] === "rename").length, 1);
});

test("a lock taken over by someone else also aborts the write", async () => {
  const fs = makeFs();
  const { store } = makeStore(fs);
  let runs = 0;
  await store.update((state) => {
    runs += 1;
    if (runs === 1) fs.files.set(LOCK_FILE, JSON.stringify({ at: "2020-01-01T00:00:00.000Z", token: "thief" }));
    projectOf(state, "a").lastCollectedDay = `run-${runs}`;
  });
  assert.equal(runs, 2);
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).projects.a.lastCollectedDay, "run-2");
});

test("a lock that keeps getting lost makes the update give up without writing", async () => {
  const fs = makeFs();
  const { store } = makeStore(fs);
  await assert.rejects(
    store.update((state) => {
      fs.files.delete(LOCK_FILE);
      projectOf(state, "a").lastCollectedDay = "never";
    }),
    /lost repeatedly/
  );
  assert.equal(fs.files.has(STATE_FILE), false);
  assert.deepEqual([...fs.files.keys()], []);
});

test("a failing final rename removes the temporary file", async () => {
  const fs = makeFs();
  fs.rename = async () => {
    throw Object.assign(new Error("disk"), { code: "ENOSPC" });
  };
  const { store } = makeStore(fs);
  await assert.rejects(
    store.update((state) => {
      projectOf(state, "a").lastCollectedDay = "x";
    }),
    /disk/
  );
  assert.deepEqual([...fs.files.keys()], []);
});

test("only the owner removes its lock", async () => {
  const fs = makeFs();
  const { store } = makeStore(fs);
  await store.update(() => {
    fs.files.set(LOCK_FILE, JSON.stringify({ pid: 7, at: new Date().toISOString(), token: "someone-else" }));
  });
  assert.equal(JSON.parse(fs.files.get(LOCK_FILE)).token, "someone-else");
  fs.files.delete(LOCK_FILE);
  await store.update(() => {
    fs.files.set(LOCK_FILE, "not json");
  });
  assert.equal(fs.files.get(LOCK_FILE), "not json");
});

test("a failure writing the lock removes the half created lock", async () => {
  const fs = makeFs();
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
  await assert.rejects(makeStore(fs).store.update(() => null), /disk full/);
  assert.equal(fs.files.has(LOCK_FILE), false);
  fs.open = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  await assert.rejects(makeStore(fs).store.update(() => null), /denied/);
});

test("only the immediate parent directory is created, never missing ancestors", async () => {
  const fs = makeFs({}, { dirs: ["/", "/data"] });
  const store = createStore({ file: "/data/clarity/state.json", fs, pid: 1 });
  await store.update((state) => {
    projectOf(state, "a").lastCollectedDay = "x";
  });
  assert.ok(fs.dirs.has("/data/clarity"));
  assert.deepEqual(fs.operations.find((operation) => operation[0] === "mkdir"), ["mkdir", "/data/clarity", false]);
  const deep = createStore({ file: "/data/a/b/state.json", fs, pid: 1 });
  await assert.rejects(
    deep.update(() => null),
    /state directory \/data\/a\/b does not exist and its parent \/data\/a does not exist either/
  );
  assert.equal(fs.dirs.has("/data/a"), false);
  const rooted = createStore({ file: "/state.json", fs: makeFs({}, { dirs: [] }), pid: 1 });
  await assert.rejects(rooted.update(() => null), /does not exist/);
});

test("a directory created concurrently is accepted, other mkdir errors are raised", async () => {
  const fs = makeFs({}, { dirs: ["/", "/data"] });
  const realMkdir = fs.mkdir;
  fs.mkdir = async (dir, options) => {
    await realMkdir(dir, options);
    throw Object.assign(new Error("exists"), { code: "EEXIST" });
  };
  const store = createStore({ file: "/data/clarity/state.json", fs, pid: 1 });
  await store.update(() => null);
  fs.dirs.delete("/data/clarity");
  fs.mkdir = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  await assert.rejects(store.update(() => null), /denied/);
  fs.stat = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  await assert.rejects(store.update(() => null), /denied/);
});

test("exclusive serializes tasks and survives failures", async () => {
  const { store } = makeStore(makeFs());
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

test("round trip through the real filesystem in a temp directory", async () => {
  const base = path.join(import.meta.dirname, ".tmp-store");
  await fsPromises.mkdir(base, { recursive: true });
  const dir = await fsPromises.mkdtemp(path.join(base, "run-"));
  try {
    const file = path.join(dir, "nested", "state.json");
    const store = createStore({ file, fs: fsPromises });
    await store.update((state) => {
      projectOf(state, "a").lastCollectedDay = "2026-11-18";
    });
    const reloaded = createStore({ file, fs: fsPromises });
    assert.equal(projectOf(await reloaded.read(), "a").lastCollectedDay, "2026-11-18");
    const lockExists = await fsPromises.access(`${file}.lock`).then(() => true, () => false);
    assert.equal(lockExists, false);
    await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        createStore({ file, fs: fsPromises }).update((state) => {
          projectOf(state, "a").history[`d${index}`] = { n: index };
        })
      )
    );
    assert.equal(Object.keys(projectOf(await reloaded.read(), "a").history).length, 6);
    await assert.rejects(
      createStore({ file: path.join(dir, "x", "y", "state.json"), fs: fsPromises }).update(() => null),
      /does not exist either/
    );
  } finally {
    await fsPromises.rm(base, { recursive: true, force: true });
  }
});
