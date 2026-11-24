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

test("the budget is per organization", async () => {
  const live = liveFactory(() => new Promise(() => {}));
  const instance = new ClientManager({ clientFactory: live.factory });
  const small = realShapedMetrics()
    .slice(0, 3)
    .map((metric) => ({ ...metric, name: `b_${metric.name}` }));
  instance.initialize(
    new Map([
      ["a", org("a", realShapedAllow(), { database: "alpha", metrics: realShapedMetrics() })],
      ["b", org("b", realShapedAllow(), { database: "alpha", metrics: small })],
    ])
  );
  const snapshot = await collectRawSnapshot(instance, RANGE, { now: NOW, budgetMs: 150 });
  assert.equal(live.aggregates, 2);
  assert.ok(snapshot.notes.includes(`a: time budget exhausted (${COUNT - 1} not queried)`));
  assert.ok(snapshot.notes.includes("b: time budget exhausted (2 not queried)"));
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
