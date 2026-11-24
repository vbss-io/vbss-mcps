import test from "node:test";
import assert from "node:assert/strict";
import { ClientManager, createClient } from "../src/client-manager.js";
import { makeManager, org } from "./helpers.js";

test("getOrgConfig rejects an unknown organization listing the available ones", () => {
  const { manager } = makeManager([org("a"), org("b")]);
  assert.throws(() => manager.getOrgConfig("zzz"), /Organization "zzz" not found. Available: a, b/);
});

test("getClient builds the client once per organization through the injected factory", async () => {
  let built = 0;
  const manager = new ClientManager({
    clientFactory: async () => {
      built += 1;
      return { id: built, close: async () => {} };
    },
  });
  manager.initialize(new Map([["a", org("a")]]));
  const first = await manager.getClient("a");
  const second = await manager.getClient("a");
  assert.equal(first, second);
  assert.equal(built, 1);
});

test("resolveDatabase prefers the explicit database and falls back to the org default", () => {
  const { manager } = makeManager([org("a", undefined, { database: "dflt" })]);
  assert.equal(manager.resolveDatabase("a", "explicit"), "explicit");
  assert.equal(manager.resolveDatabase("a"), "dflt");
});

test("getDatabase resolves the explicit or default database name", async () => {
  const { manager, calls } = makeManager([org("a")]);
  await manager.getDatabase("a", "other");
  await manager.getDatabase("a");
  assert.deepEqual(calls, ["db:other", "db:demo"]);
});

test("getOrganizations exposes allowlist_active only when an allowlist is set", () => {
  const { manager } = makeManager([org("plain"), org("fenced", "demo.items")]);
  const [plain, fenced] = manager.getOrganizations();
  assert.deepEqual(plain, { key: "plain", label: "plain", default_database: "demo" });
  assert.deepEqual(fenced, { key: "fenced", label: "fenced", default_database: "demo", allowlist_active: true });
  assert.equal(JSON.stringify(fenced).includes("mongodb://"), false);
});

test("testConnection reports success and failure", async () => {
  const { manager } = makeManager([org("a")]);
  assert.deepEqual(await manager.testConnection("a"), { connected: true });
  const broken = new ClientManager({
    clientFactory: async () => {
      throw new Error("refused");
    },
  });
  broken.initialize(new Map([["a", org("a")]]));
  assert.deepEqual(await broken.testConnection("a"), { connected: false, error: "refused" });
});

test("close closes every created client", async () => {
  const closed = [];
  const manager = new ClientManager({
    clientFactory: async (config) => ({ close: async () => closed.push(config.key) }),
  });
  manager.initialize(new Map([["a", org("a")], ["b", org("b")]]));
  await manager.getClient("a");
  await manager.getClient("b");
  await manager.close();
  assert.deepEqual(closed.sort(), ["a", "b"]);
});

test("createClient builds the driver client with pool and timeout options and connects", async () => {
  const seen = [];
  class FakeMongoClient {
    constructor(url, options) {
      seen.push({ url, options });
    }
    async connect() {
      seen.push("connected");
    }
  }
  const client = await createClient({ url: "mongodb://x/y", tlsAllowInvalidCertificates: true }, FakeMongoClient);
  assert.ok(client instanceof FakeMongoClient);
  assert.deepEqual(seen[0], {
    url: "mongodb://x/y",
    options: {
      maxPoolSize: 3,
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
      socketTimeoutMS: 65000,
      tlsAllowInvalidCertificates: true,
    },
  });
  assert.equal(seen[1], "connected");
  await createClient({ url: "mongodb://x/y", tlsAllowInvalidCertificates: false }, FakeMongoClient);
  assert.equal("tlsAllowInvalidCertificates" in seen[2].options, false);
});

test("getOrganizations exposes metrics_active only when metrics are configured", () => {
  const { manager } = makeManager([org("plain"), org("measured", undefined, { metrics: [{ name: "m" }] })]);
  const [plain, measured] = manager.getOrganizations();
  assert.deepEqual(plain, { key: "plain", label: "plain", default_database: "demo" });
  assert.deepEqual(measured, { key: "measured", label: "measured", default_database: "demo", metrics_active: true });
});
