import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ClientManager } from "../src/client-manager.js";
import { isConnectionError } from "../src/connection-error.js";
import { collectRawSnapshot } from "../src/raw-snapshot.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { org } from "./helpers.js";
import { parseSourceHealth, parseSourceSnapshot } from "./hub-contract.js";
import { deterministicClient, realShapedAllow, realShapedMetrics } from "./real-shape.js";

const NOW = new Date("2026-11-18T12:00:00Z");
const RANGE = { from: "2026-08-01", to: "2026-10-31" };
const COUNT = 69;
const BOUND_MS = 3000;
const GOLDEN_SNAPSHOT_SHA = "4dd4df716b362f386d8b9bad6b7e431e2c2c2309aa8e35439eb9b26a336110bf";

function named(name, extra = {}) {
  return Object.assign(new Error("boom"), { name }, extra);
}

function later(error, ms) {
  return new Promise((_, reject) => setTimeout(() => reject(error), ms));
}

function shaped(factory, options = {}) {
  const instance = new ClientManager({ clientFactory: factory, ...options });
  instance.initialize(new Map([["demo", org("demo", realShapedAllow(), { database: "alpha", metrics: realShapedMetrics() })]]));
  return instance;
}

function liveFactory(aggregate) {
  const state = { aggregates: 0, connects: 0 };
  state.factory = async () => {
    state.connects += 1;
    return {
      db: () => ({
        collection: () => ({
          aggregate: () => ({
            toArray: async () => {
              state.aggregates += 1;
              return aggregate(state.aggregates);
            },
          }),
        }),
        command: async () => ({ ok: 1 }),
      }),
      close: async () => {},
    };
  };
  return state;
}

function assertAllUnknown(snapshot) {
  assert.ok(snapshot.series.length >= COUNT);
  for (const series of snapshot.series) {
    for (const point of series.points) {
      assert.equal(point.value, null);
      assert.equal(point.completeness, "unknown");
    }
  }
}

test("the real-shaped fixture has the production metric count and spans every database", () => {
  assert.equal(realShapedMetrics().length, COUNT);
  assert.equal(new Set(realShapedMetrics().map((metric) => metric.database)).size, 11);
});

test("a real-shaped collection against an unreachable database connects once and stays bounded", async () => {
  let connects = 0;
  const instance = shaped(async () => {
    connects += 1;
    return later(named("MongoServerSelectionError"), 150);
  });
  const started = Date.now();
  const snapshot = await collectSourceSnapshot(instance, RANGE, { now: NOW });
  assert.equal(connects, 1);
  assert.ok(Date.now() - started < BOUND_MS);
  assertAllUnknown(snapshot);
  assert.equal(snapshot.notes.at(-1), `demo: network error (${COUNT - 1} not queried)`);
  parseSourceSnapshot(snapshot);
});

test("health followed by snapshot waits for the unreachable database only once", async () => {
  let connects = 0;
  const instance = shaped(async () => {
    connects += 1;
    return later(named("MongoServerSelectionError"), 150);
  });
  const started = Date.now();
  const health = await collectSourceHealth(instance, NOW);
  const snapshot = await collectSourceSnapshot(instance, RANGE, { now: NOW });
  assert.equal(connects, 1);
  assert.ok(Date.now() - started < 400);
  assert.equal(health.details["demo.connected"], false);
  assertAllUnknown(snapshot);
  parseSourceHealth(health);
  parseSourceSnapshot(snapshot);
});

test("concurrent health and snapshot calls share a single connection attempt", async () => {
  let connects = 0;
  const instance = shaped(async () => {
    connects += 1;
    return later(named("MongoNetworkError"), 120);
  });
  await Promise.all([collectSourceHealth(instance, NOW), collectSourceSnapshot(instance, RANGE, { now: NOW }), instance.testConnection("demo")]);
  assert.equal(connects, 1);
});

test("source_health stops querying after the first connection failure of a connected database", async () => {
  const live = liveFactory(() => later(named("MongoNetworkError"), 40));
  const instance = shaped(live.factory);
  const started = Date.now();
  const health = await collectSourceHealth(instance, NOW);
  assert.equal(live.aggregates, 1);
  assert.ok(Date.now() - started < BOUND_MS);
  assert.equal(health.details["demo.connected"], true);
  const skipped = Object.entries(health.details).filter(([, value]) => value === "skipped: connection failed");
  assert.equal(skipped.length, COUNT - 1);
  assert.equal(health.ok, false);
  parseSourceHealth(health);
});

test("a hung database call is cut by the snapshot budget and the rest is skipped", async () => {
  const live = liveFactory(() => new Promise(() => {}));
  const instance = shaped(live.factory);
  const started = Date.now();
  const snapshot = await collectRawSnapshotThroughSource(instance, 300);
  assert.equal(live.aggregates, 1);
  assert.ok(Date.now() - started < BOUND_MS);
  assertAllUnknown(snapshot);
  assert.deepEqual(snapshot.notes.slice(-2), ["demo/metric_0@proj-0: timeout", `demo: time budget exhausted (${COUNT - 1} not queried)`]);
  parseSourceSnapshot(snapshot);
});

async function collectRawSnapshotThroughSource(instance, budgetMs) {
  return collectSourceSnapshot(instance, RANGE, { now: NOW, budgetMs });
}

test("a slow database is bounded by the budget and keeps what was already read", async () => {
  const live = liveFactory(
    (call) =>
      new Promise((resolve) =>
        setTimeout(() => resolve([{ _id: { period: "2026-10", d0: "x", d1: "y" }, value: call, count: 9 }]), 90)
      )
  );
  const instance = shaped(live.factory);
  const started = Date.now();
  const snapshot = await collectRawSnapshotThroughSource(instance, 350);
  assert.ok(Date.now() - started < BOUND_MS);
  assert.ok(live.aggregates >= 2 && live.aggregates < 10, `aggregates ${live.aggregates}`);
  assert.ok(snapshot.series.some((series) => series.points.some((point) => point.value !== null)));
  assert.match(snapshot.notes.at(-1), /^demo: time budget exhausted \(\d+ not queried\)$/);
  parseSourceSnapshot(snapshot);
});

function twoOrgs(factory, options = {}) {
  const instance = new ClientManager({ clientFactory: factory, ...options });
  const second = realShapedMetrics()
    .slice(0, 3)
    .map((metric) => ({ ...metric, name: `b_${metric.name}` }));
  instance.initialize(
    new Map([
      ["a", org("a", realShapedAllow(), { database: "alpha", metrics: realShapedMetrics() })],
      ["b", org("b", realShapedAllow(), { database: "alpha", metrics: second })],
    ])
  );
  return instance;
}

test("one budget is shared by every organization of a snapshot call", async () => {
  const live = liveFactory(() => new Promise(() => {}));
  const started = Date.now();
  const snapshot = await collectRawSnapshot(twoOrgs(live.factory), RANGE, { now: NOW, budgetMs: 300 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 250 && elapsed < 600, `took ${elapsed} ms`);
  assert.equal(live.aggregates, 1);
  assert.ok(snapshot.notes.includes(`a: time budget exhausted (${COUNT - 1} not queried)`));
  assert.ok(snapshot.notes.includes("b: time budget exhausted (3 not queried)"));
});

test("one budget is shared by every organization of a health call", async () => {
  const live = liveFactory(() => new Promise(() => {}));
  const started = Date.now();
  const health = await collectSourceHealth(twoOrgs(live.factory), NOW, "UTC", { budgetMs: 300 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 250 && elapsed < 600, `took ${elapsed} ms`);
  assert.ok(health.problems.includes("b: time budget exhausted"));
  assert.equal(health.details["b.connected"], false);
  assert.equal(health.credential.state, "unknown");
  parseSourceHealth(health);
});

test("source_health is bounded when the server completes the handshake but hangs on commands", async () => {
  let closed = 0;
  const instance = shaped(
    async () => ({
      db: () => ({ command: () => new Promise(() => {}) }),
      close: async () => {
        closed += 1;
      },
    }),
    { pingTimeoutMs: 120 }
  );
  const started = Date.now();
  const health = await collectSourceHealth(instance, NOW);
  assert.ok(Date.now() - started < 1000);
  assert.equal(health.details["demo.connected"], false);
  assert.deepEqual(
    health.problems.filter((problem) => problem.startsWith("demo:")),
    ["demo: connection failed (network error)"]
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, 1);
  parseSourceHealth(health);
});

test("the connection test is cut by the shared deadline even when the connection never completes", async () => {
  const instance = shaped(() => new Promise(() => {}));
  const started = Date.now();
  const health = await collectSourceHealth(instance, NOW, "UTC", { budgetMs: 200 });
  assert.ok(Date.now() - started < 1000);
  assert.equal(health.details["demo.connected"], false);
});

test("three hung snapshots release their clients and the fourth call succeeds on a recovered server", async () => {
  const closes = [];
  let builds = 0;
  const instance = shaped(async () => {
    builds += 1;
    const id = builds;
    const hung = id <= 3;
    return {
      db: () => ({
        collection: () => ({
          aggregate: () => ({
            toArray: () =>
              hung
                ? new Promise(() => {})
                : Promise.resolve([{ _id: { period: "2026-10", d0: "x", d1: "y" }, value: 5, count: 9 }]),
          }),
        }),
      }),
      close: async (force) => closes.push([id, force]),
    };
  });
  for (let call = 0; call < 3; call += 1) {
    assertAllUnknown(await collectSourceSnapshot(instance, RANGE, { now: NOW, budgetMs: 150 }));
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closes, [[1, true], [2, true], [3, true]]);
  const recovered = await collectSourceSnapshot(instance, RANGE, { now: NOW, budgetMs: 5000 });
  assert.equal(builds, 4);
  assert.ok(recovered.series.some((series) => series.points.some((point) => point.value === 5)));
  assert.equal(recovered.notes.some((note) => note.includes("budget")), false);
});

test("a hung connection attempt abandoned by the budget does not block the next call", async () => {
  let builds = 0;
  const instance = shaped(async () => {
    builds += 1;
    if (builds === 1) return new Promise(() => {});
    return deterministicClient().client;
  });
  assertAllUnknown(await collectSourceSnapshot(instance, RANGE, { now: NOW, budgetMs: 150 }));
  const second = await collectSourceSnapshot(instance, RANGE, { now: NOW, budgetMs: 5000 });
  assert.equal(builds, 2);
  assert.ok(second.series.some((series) => series.points.some((point) => point.value !== null)));
});

test("a connection that finishes after its attempt was reset is closed and never cached", async () => {
  const closes = [];
  let release;
  const manager = new ClientManager({
    clientFactory: () =>
      new Promise((resolve) => {
        release = () => resolve({ close: async (force) => closes.push(force) });
      }),
  });
  manager.initialize(new Map([["a", org("a")]]));
  const abandoned = manager.getClient("a");
  manager.reset("a");
  release();
  await abandoned;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closes, [true]);
  assert.equal(manager.clients.has("a"), false);
});

test("a replayed failure never extends the failure memory, so health recovers once the database is back", async () => {
  let now = 0;
  let up = false;
  let connects = 0;
  const manager = new ClientManager({
    clock: () => now,
    clientFactory: async () => {
      connects += 1;
      if (!up) throw named("MongoServerSelectionError");
      return { db: () => ({ command: async () => ({ ok: 1 }) }), close: async () => {} };
    },
  });
  const metrics = realShapedMetrics().slice(0, 2);
  manager.initialize(new Map([["demo", org("demo", realShapedAllow(), { database: "alpha", metrics })]]));
  assert.equal((await collectSourceHealth(manager, NOW)).details["demo.connected"], false);
  up = true;
  now = 10000;
  assert.equal((await collectSourceHealth(manager, NOW)).details["demo.connected"], false);
  assert.equal(connects, 1);
  now = 16000;
  assert.equal((await collectSourceHealth(manager, NOW)).details["demo.connected"], true);
  assert.equal(connects, 2);
});

test("the success path of a real-shaped collection is byte for byte the one of main", async () => {
  const state = deterministicClient();
  const instance = shaped(async () => state.client);
  const snapshot = await collectSourceSnapshot(instance, RANGE, { now: NOW });
  assert.equal(state.aggregates, COUNT);
  assert.deepEqual(state.options[0], { maxTimeMS: 60000 });
  assert.equal(createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"), GOLDEN_SNAPSHOT_SHA);
  parseSourceSnapshot(snapshot);
});

test("a recent connection failure is replayed without a new attempt until the cooldown passes", async () => {
  let connects = 0;
  let now = 1000;
  const manager = new ClientManager({
    clock: () => now,
    unreachableCooldownMs: 500,
    clientFactory: async () => {
      connects += 1;
      if (connects === 1) throw named("MongoServerSelectionError");
      return { id: connects, close: async () => {} };
    },
  });
  manager.initialize(new Map([["a", org("a")]]));
  await assert.rejects(manager.getClient("a"), { name: "MongoServerSelectionError" });
  await assert.rejects(manager.getClient("a"), { name: "MongoServerSelectionError" });
  assert.equal(connects, 1);
  now += 501;
  assert.equal((await manager.getClient("a")).id, 2);
  assert.equal(connects, 2);
});

test("a failure that is not a connection error is never replayed", async () => {
  let connects = 0;
  const manager = new ClientManager({
    clientFactory: async () => {
      connects += 1;
      throw new Error("auth");
    },
  });
  manager.initialize(new Map([["a", org("a")]]));
  await assert.rejects(manager.getClient("a"));
  await assert.rejects(manager.getClient("a"));
  assert.equal(connects, 2);
});

test("a ping that fails on a cached client drops it so the next attempt reconnects", async () => {
  const closed = [];
  let now = 0;
  let builds = 0;
  const manager = new ClientManager({
    clock: () => now,
    unreachableCooldownMs: 100,
    clientFactory: async () => {
      builds += 1;
      const id = builds;
      return {
        id,
        db: () => ({ command: async () => (id === 1 ? Promise.reject(named("MongoServerSelectionError")) : { ok: 1 }) }),
        close: async () => closed.push(id),
      };
    },
  });
  manager.initialize(new Map([["a", org("a")]]));
  assert.deepEqual(await manager.testConnection("a"), { connected: false, error: "boom", unreachable: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closed, [1]);
  now += 101;
  assert.deepEqual(await manager.testConnection("a"), { connected: true });
  assert.equal(builds, 2);
});

test("a ping failure that is not a connection error keeps the cached client", async () => {
  let builds = 0;
  const manager = new ClientManager({
    clientFactory: async () => {
      builds += 1;
      return { db: () => ({ command: async () => Promise.reject(new Error("denied")) }), close: async () => {} };
    },
  });
  manager.initialize(new Map([["a", org("a")]]));
  assert.equal((await manager.testConnection("a")).connected, false);
  assert.equal((await manager.testConnection("a")).connected, false);
  assert.equal(builds, 1);
});

test("closing a dropped client that throws or has no close is swallowed", async () => {
  const manager = new ClientManager({
    clientFactory: async () => ({
      db: () => ({ command: async () => Promise.reject(named("MongoNetworkError")) }),
      close: async () => {
        throw new Error("close failed");
      },
    }),
  });
  manager.initialize(new Map([["a", org("a")]]));
  assert.equal((await manager.testConnection("a")).unreachable, true);
  const bare = new ClientManager({
    clientFactory: async () => ({ db: () => ({ command: async () => Promise.reject(named("MongoNetworkError")) }) }),
  });
  bare.initialize(new Map([["a", org("a")]]));
  assert.equal((await bare.testConnection("a")).unreachable, true);
  await new Promise((resolve) => setImmediate(resolve));
});

const MORE_CONNECTION_ERRORS = [
  ["not connected", named("MongoNotConnectedError")],
  ["pool cleared", named("MongoPoolClearedError")],
  ["pool closed", named("MongoPoolClosedError")],
  ["server closed", named("MongoServerClosedError")],
  ["srv without records", named("Error", { code: "ENODATA" })],
  ["dns refused", named("Error", { code: "EREFUSED" })],
  ["dns bad response", named("Error", { code: "EBADRESP" })],
  ["dns cancelled", named("Error", { code: "ECANCELLED" })],
  ["dns malformed", named("Error", { code: "EFORMERR" })],
  ["dns not implemented", named("Error", { code: "ENOTIMP" })],
  ["dns eof", named("Error", { code: "EOF" })],
];

for (const [label, error] of MORE_CONNECTION_ERRORS) {
  test(`a ${label} error is a connection error and stops the collection`, async () => {
    assert.equal(isConnectionError(error), true);
    const live = liveFactory(() => {
      throw error;
    });
    const snapshot = await collectSourceSnapshot(shaped(live.factory), RANGE, { now: NOW });
    assert.equal(live.aggregates, 1);
    assertAllUnknown(snapshot);
  });
}

test("source_health is cut by its budget when the database hangs and skips the rest", async () => {
  const live = liveFactory(() => new Promise(() => {}));
  const instance = shaped(live.factory);
  const started = Date.now();
  const health = await collectSourceHealth(instance, NOW, "UTC", { budgetMs: 250 });
  assert.equal(live.aggregates, 1);
  assert.ok(Date.now() - started < BOUND_MS);
  const skipped = Object.entries(health.details).filter(([, value]) => value === "skipped: time budget exhausted");
  assert.equal(skipped.length, COUNT - 1);
  assert.equal(health.ok, false);
  parseSourceHealth(health);
});

test("source_health with a slow database stops once its budget is spent", async () => {
  const live = liveFactory(() => new Promise((resolve) => setTimeout(() => resolve([]), 80)));
  const instance = shaped(live.factory);
  const started = Date.now();
  const health = await collectSourceHealth(instance, NOW, "UTC", { budgetMs: 300 });
  assert.ok(Date.now() - started < BOUND_MS);
  assert.ok(live.aggregates < COUNT);
  assert.ok(Object.values(health.details).includes("skipped: time budget exhausted"));
  parseSourceHealth(health);
});

test("a connection error during a query drops the client and the next call reconnects without waiting", async () => {
  const closes = [];
  let builds = 0;
  const instance = shaped(async () => {
    builds += 1;
    const id = builds;
    return {
      db: () => ({
        collection: () => ({
          aggregate: () => ({
            toArray: () =>
              id === 1 ? Promise.reject(named("MongoNetworkTimeoutError")) : Promise.resolve([{ _id: { period: "2026-10", d0: "x", d1: "y" }, value: 7, count: 9 }]),
          }),
        }),
      }),
      close: async (force) => closes.push([id, force]),
    };
  });
  assertAllUnknown(await collectSourceSnapshot(instance, RANGE, { now: NOW }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closes, [[1, true]]);
  const next = await collectSourceSnapshot(instance, RANGE, { now: NOW });
  assert.equal(builds, 2);
  assert.ok(next.series.some((series) => series.points.some((point) => point.value === 7)));
});

test("source_health drops the client after a connection error during a metric check", async () => {
  const closes = [];
  const instance = shaped(async () => ({
    db: () => ({
      command: async () => ({ ok: 1 }),
      collection: () => ({ aggregate: () => ({ toArray: () => Promise.reject(named("MongoNetworkError")) }) }),
    }),
    close: async (force) => closes.push(force),
  }));
  await collectSourceHealth(instance, NOW);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closes, [true]);
});

function slowHandshake(ms, closes = []) {
  const state = { builds: 0, closes };
  state.factory = async () => {
    state.builds += 1;
    const id = state.builds;
    await new Promise((resolve) => setTimeout(resolve, ms));
    const base = deterministicClient().client;
    return { ...base, db: (name) => ({ ...base.db(name), command: async () => ({ ok: 1 }) }), close: async (force) => closes.push([id, force]) };
  };
  return state;
}

test("an expired caller never closes a connection attempt another caller is awaiting", async () => {
  const slow = slowHandshake(400);
  const instance = shaped(slow.factory);
  const [expired, health] = await Promise.all([
    collectSourceSnapshot(instance, RANGE, { now: NOW, budgetMs: 150 }),
    collectSourceHealth(instance, NOW),
  ]);
  assertAllUnknown(expired);
  assert.equal(slow.builds, 1);
  assert.equal(health.details["demo.connected"], true);
  assert.equal(health.problems.some((problem) => problem.includes("connection failed")), false);
  assert.deepEqual(slow.closes, []);
  const normal = await collectSourceSnapshot(instance, RANGE, { now: NOW });
  assert.equal(slow.builds, 1);
  assert.ok(normal.series.some((series) => series.points.some((point) => point.value !== null)));
});

test("a normal snapshot concurrent with an expired one collects normally", async () => {
  const slow = slowHandshake(400);
  const instance = shaped(slow.factory);
  const [expired, normal] = await Promise.all([
    collectSourceSnapshot(instance, RANGE, { now: NOW, budgetMs: 150 }),
    collectSourceSnapshot(instance, RANGE, { now: NOW }),
  ]);
  assertAllUnknown(expired);
  assert.equal(slow.builds, 1);
  assert.deepEqual(slow.closes, []);
  assert.equal(normal.notes.some((note) => note.includes("budget") || note.includes("network")), false);
  assert.ok(normal.series.some((series) => series.points.some((point) => point.value !== null)));
});

test("the last caller to give up releases the client but an earlier giver-upper does not", async () => {
  const closes = [];
  const manager = new ClientManager({ clientFactory: async () => ({ close: async (force) => closes.push(force) }) });
  manager.initialize(new Map([["a", org("a")]]));
  await manager.getClient("a");
  const never = () => new Promise(() => {});
  const patient = manager.guarded("a", () => new Promise((resolve) => setTimeout(resolve, 200)));
  await assert.rejects(manager.guarded("a", never, 50), { name: "BudgetTimeoutError" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closes, []);
  assert.equal(manager.clients.has("a"), true);
  await patient;
  await assert.rejects(manager.guarded("a", never, 50), { name: "BudgetTimeoutError" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(closes, [true]);
  assert.equal(manager.clients.has("a"), false);
});

test("a deadline hit while connecting reports the budget, not a connection failure, and leaves no failure memory", async () => {
  const slow = slowHandshake(400);
  const instance = shaped(slow.factory);
  const health = await collectSourceHealth(instance, NOW, "UTC", { budgetMs: 100 });
  assert.equal(health.details["demo.connected"], false);
  assert.deepEqual(
    health.problems.filter((problem) => problem.startsWith("demo:")),
    ["demo: time budget exhausted"]
  );
  assert.equal(instance.unreachable.size, 0);
  parseSourceHealth(health);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.deepEqual(slow.closes, [[1, true]]);
  const retry = await collectSourceHealth(instance, NOW);
  assert.equal(retry.details["demo.connected"], true);
  assert.equal(slow.builds, 2);
});
