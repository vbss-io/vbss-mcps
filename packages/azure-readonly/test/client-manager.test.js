import { test } from "node:test";
import assert from "node:assert/strict";
import { AzureCliCredential, ClientSecretCredential } from "@azure/identity";
import { ClientManager, createCredential } from "../src/client-manager.js";
import { cliOrg, makeManager, SUB_A, SUB_B } from "./helpers.js";

const spConfig = {
  key: "acme",
  label: "acme",
  authMode: "sp",
  tenantId: "00000000-0000-0000-0000-000000000001",
  clientId: "client-1",
  clientSecret: "secret-1",
  subscriptionId: SUB_A,
  subscriptionIds: [SUB_A],
};

test("cli mode selects AzureCliCredential", () => {
  assert.ok(createCredential(cliOrg("acme", [SUB_A])) instanceof AzureCliCredential);
});

test("cli mode accepts a tenant id", () => {
  const credential = createCredential(cliOrg("acme", [SUB_A], { tenantId: "00000000-0000-0000-0000-000000000002" }));
  assert.ok(credential instanceof AzureCliCredential);
});

test("sp mode selects ClientSecretCredential", () => {
  assert.ok(createCredential(spConfig) instanceof ClientSecretCredential);
});

test("config without authMode falls back to the service principal credential", () => {
  const { authMode, ...legacy } = spConfig;
  assert.ok(createCredential(legacy) instanceof ClientSecretCredential);
});

test("default factory builds every SDK client and caches them per org", () => {
  const manager = new ClientManager();
  manager.initialize(new Map([["acme", cliOrg("acme", [SUB_A])]]));
  const clients = manager.getClients("acme");
  for (const name of ["credential", "resourceGraph", "resources", "costManagement", "subscriptions", "monitor"]) {
    assert.ok(clients[name], `missing ${name}`);
  }
  assert.equal(clients.subscriptionId, SUB_A);
  assert.equal(manager.getClients("acme"), clients);
});

test("unknown org lists the available ones", () => {
  const manager = new ClientManager();
  manager.initialize(new Map([["acme", cliOrg("acme", [SUB_A])]]));
  assert.throws(() => manager.getClients("nope"), /Organization "nope" not found. Available: acme/);
});

test("getOrganizations keeps its original shape", () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A, SUB_B], { label: "Acme Corp" })]);
  assert.deepEqual(manager.getOrganizations(), [{ key: "acme", label: "Acme Corp", subscriptionId: SUB_A }]);
});

test("getSubscriptionIds returns the declared list or falls back to the main subscription", () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A, SUB_B])]);
  assert.deepEqual(manager.getSubscriptionIds("acme"), [SUB_A, SUB_B]);
  const legacy = new ClientManager();
  legacy.initialize(new Map([["old", { key: "old", label: "old", subscriptionId: SUB_A }]]));
  assert.deepEqual(legacy.getSubscriptionIds("old"), [SUB_A]);
});

test("testConnection reports success and failure", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])]);
  assert.deepEqual(await manager.testConnection("acme"), {
    connected: true,
    subscriptionName: `Sub ${SUB_A.slice(0, 4)}`,
    state: "Enabled",
  });
  const failing = makeManager([cliOrg("acme", [SUB_A])], {
    get: () => {
      throw new Error("boom");
    },
  });
  assert.deepEqual(await failing.manager.testConnection("acme"), { connected: false, error: "azure error" });
});
