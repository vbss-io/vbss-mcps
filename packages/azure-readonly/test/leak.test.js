import { test } from "node:test";
import assert from "node:assert/strict";
import { registerTools } from "../src/tools.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { cliOrg, fakeClock, fastSettings, makeFakeServer, makeManager, SUB_A, SUB_B } from "./helpers.js";

const NOW = new Date("2026-11-18T12:00:00Z");
const RAW = "The client bob@example.com with object id 7c0d3f9e-aaaa-bbbb-cccc-SECRETTEXT does not have authorization to perform action";
const LEAK = /bob@example\.com|7c0d3f9e|SECRETTEXT|does not have authorization/;
const CLASS =
  /^Error: (unauthorized|permission denied \([^)]+\)( \(missing role: [^)]+\))?|not found \([^)]+\)|throttled|bad request|azure error( \d+)?|network error|cli auth failed)$/;
const VAULT_ID = `/subscriptions/${SUB_A}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm1`;

function failure(variant) {
  const error = new Error(RAW);
  if (variant !== "plain") error.statusCode = variant;
  error.code = "AuthorizationFailed";
  return error;
}

function exploding(variant) {
  const fail = async () => {
    throw failure(variant);
  };
  const iterable = () => ({
    [Symbol.asyncIterator]() {
      return { next: fail };
    },
  });
  return () => ({
    subscriptions: { subscriptions: { get: fail, list: iterable } },
    resourceGraph: { resources: fail },
    resources: { resources: { getById: fail }, resourceGroups: { list: iterable } },
    costManagement: { query: { usage: fail } },
    monitor: { metricDefinitions: { list: iterable }, metrics: { list: fail } },
    rest: { get: fail, post: fail, getPaged: fail },
  });
}

const CALLS = [
  ["list_organizations", {}],
  ["list_subscriptions", { org: "acme" }],
  ["query_resources", { org: "acme", query: "Resources | take 1" }],
  ["get_resource", { org: "acme", resourceId: VAULT_ID, apiVersion: "2024-03-01" }],
  ["list_resource_groups", { org: "acme" }],
  ["query_costs", { org: "acme", timeframe: "MonthToDate", granularity: "None", groupBy: "ResourceGroup" }],
  ["get_cost_by_resource_group", { org: "acme", timeframe: "MonthToDate", top: 5 }],
  ["get_cost_by_service", { org: "acme", timeframe: "MonthToDate", top: 5 }],
  ["get_daily_costs", { org: "acme", timeframe: "MonthToDate" }],
  ["list_metric_definitions", { org: "acme", resourceUri: VAULT_ID }],
  ["query_metrics", { org: "acme", resourceUri: VAULT_ID, metricNames: "Percentage CPU", timespan: "P1D" }],
  ["list_vnets", { org: "acme" }],
  ["get_cost_breakdown", { organization: "acme", from: "2026-10-01", to: "2026-10-31", granularity: "None", costType: "ActualCost" }],
  ["source_health", {}],
  ["source_snapshot", { from: "2026-11-01", to: "2026-11-30" }],
  ["get_credit_status", { organization: "acme" }],
  ["list_expiring_secrets", { organization: "acme", withinDays: 30 }],
  ["get_cost_forecast", { organization: "acme" }],
  ["get_ai_usage", { organization: "acme", from: "2026-11-16", to: "2026-11-18" }],
  ["get_vm_metrics", { organization: "acme", from: "2026-11-16", to: "2026-11-18" }],
  ["get_advisor_recommendations", { organization: "acme" }],
  ["get_resource_health", { organization: "acme" }],
  ["get_quotas", { organization: "acme", provider: "all", minPercent: 0, location: "brazilsouth" }],
];

const EXPECTED = new Map([
  [401, /unauthorized/],
  [403, /permission denied/],
  [404, /not found/],
  [400, /bad request/],
  [500, /azure error 500/],
  ["plain", /azure error|cli auth failed|network error/],
]);

for (const variant of [401, 403, 404, 400, 500, "plain"]) {
  test(`no Azure free text reaches any tool output (error ${variant})`, async () => {
    const clock = fakeClock();
    const credit = { start: "2026-08-01", end: "2026-11-29", initial: 100, currency: "BRL" };
    const { manager } = makeManager([cliOrg("acme", [SUB_A], { credit, keyVaults: ["kv-one"], vms: [VAULT_ID] })], {
      get: async () => {
        throw failure(variant);
      },
      usage: async () => {
        throw failure(variant);
      },
      clients: exploding(variant),
    });
    const server = makeFakeServer();
    registerTools(server, manager, { now: () => NOW, settings: fastSettings({ costTag: "project", costTagExplicit: true, keyVaultExclude: null }, clock) });
    let classified = 0;
    for (const [name, args] of CALLS) {
      const result = await server.call(name, args);
      const text = result.content[0].text;
      assert.doesNotMatch(text, LEAK, name);
      if (result.isError) {
        assert.match(text, CLASS, name);
        classified += 1;
      }
    }
    assert.ok(classified >= 12, String(classified));
    const sample = await server.call("query_resources", CALLS[2][1]);
    assert.match(sample.content[0].text, EXPECTED.get(variant));
  });
}

test("health and snapshot problems, details and notes stay class-only for every failing path", async () => {
  for (const variant of [401, 403, "plain"]) {
    const clock = fakeClock();
    const { manager } = makeManager([cliOrg("acme", [SUB_A], { keyVaults: ["kv-one"], credit: { start: "2026-08-01", end: "2026-11-29", initial: 1, currency: "BRL" } })], {
      usage: async () => {
        throw failure(variant);
      },
      clients: exploding(variant),
    });
    const settings = fastSettings({ costTag: "project", costTagExplicit: true, keyVaultExclude: null }, clock);
    const health = await collectSourceHealth(manager, NOW, settings);
    const snapshot = await collectSourceSnapshot(manager, { from: "2026-11-01", to: "2026-11-30" }, NOW, settings);
    assert.doesNotMatch(JSON.stringify(health), LEAK);
    assert.doesNotMatch(JSON.stringify(snapshot), LEAK);
  }
  const { manager } = makeManager([cliOrg("acme", [SUB_B])], {
    get: async () => {
      throw failure(401);
    },
    usage: async () => ({ columns: [], rows: [] }),
  });
  const auth = await collectSourceHealth(manager, NOW);
  assert.doesNotMatch(JSON.stringify(auth), LEAK);
  assert.match(auth.problems[0], /authentication failed: unauthorized$/);
  assert.equal(auth.details[`acme.${SUB_B}.authError`], "unauthorized");
});

test("the next page error of a cost query is class-only", async () => {
  const NEXT = `https://management.azure.com/subscriptions/${SUB_A}/providers/Microsoft.CostManagement/query?$skiptoken=t`;
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => ({ columns: [{ name: "PreTaxCost" }], rows: [[1]], nextLink: NEXT }),
    next: async () => ({ status: "403", body: { error: { code: "AuthorizationFailed", message: RAW } } }),
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, fastSettings({ costTag: null, costTagExplicit: false, keyVaultExclude: null }));
  assert.doesNotMatch(JSON.stringify(snapshot), LEAK);
  assert.ok(snapshot.notes.some((note) => note.includes("permission denied (cost management)")));
});
