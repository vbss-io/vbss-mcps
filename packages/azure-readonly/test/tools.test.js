import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools } from "../src/tools.js";
import { cliOrg, costResult, makeFakeServer, makeManager, parseText, SUB_A } from "./helpers.js";

const EXISTING = [
  "list_organizations",
  "list_subscriptions",
  "query_resources",
  "get_resource",
  "list_resource_groups",
  "query_costs",
  "get_cost_by_resource_group",
  "get_cost_by_service",
  "get_daily_costs",
  "list_metric_definitions",
  "query_metrics",
  "list_vnets",
];

const NEW = [
  "get_cost_breakdown",
  "source_health",
  "source_snapshot",
  "get_credit_status",
  "list_expiring_secrets",
  "get_cost_forecast",
  "get_ai_usage",
  "get_vm_metrics",
  "get_advisor_recommendations",
  "get_resource_health",
  "get_quotas",
];

test("existing tools keep their names and the new ones are added", () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], { usage: async () => costResult([], []) });
  const server = makeFakeServer();
  registerTools(server, manager);
  assert.deepEqual([...server.tools.keys()], [...EXISTING, ...NEW]);
});

test("existing tools keep their parameters", () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], { usage: async () => costResult([], []) });
  const server = makeFakeServer();
  registerTools(server, manager);
  const params = (name) => Object.keys(server.tools.get(name).schema);
  assert.deepEqual(params("list_organizations"), []);
  assert.deepEqual(params("list_subscriptions"), ["org"]);
  assert.deepEqual(params("query_costs"), [
    "org",
    "timeframe",
    "startDate",
    "endDate",
    "granularity",
    "groupBy",
    "filterDimension",
    "filterValues",
  ]);
  assert.deepEqual(params("get_cost_by_service"), ["org", "timeframe", "startDate", "endDate", "top"]);
  assert.deepEqual(params("get_daily_costs"), ["org", "timeframe", "startDate", "endDate", "groupBy"]);
  assert.deepEqual(params("get_resource"), ["org", "resourceId", "apiVersion"]);
  assert.deepEqual(params("source_health"), []);
  assert.deepEqual(params("source_snapshot"), ["from", "to"]);
  assert.deepEqual(params("get_cost_breakdown"), [
    "organization",
    "subscriptionId",
    "from",
    "to",
    "granularity",
    "groupBy",
    "costType",
    "groupByTag",
  ]);
});

test("registration works against the real MCP server", () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], { usage: async () => costResult([], []) });
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerTools(server, manager);
  assert.deepEqual(Object.keys(server._registeredTools), [...EXISTING, ...NEW]);
});

test("query_costs still sends the original Usage / PreTaxCost query", async () => {
  const { manager, calls } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost", "ResourceGroup"], [[2, "rg-a"]]),
  });
  const server = makeFakeServer();
  registerTools(server, manager);
  const out = parseText(
    await server.call("query_costs", { org: "acme", timeframe: "MonthToDate", granularity: "None", groupBy: "ResourceGroup" })
  );
  assert.equal(calls.usage[0].definition.type, "Usage");
  assert.deepEqual(calls.usage[0].definition.dataset.aggregation, { totalCost: { name: "PreTaxCost", function: "Sum" } });
  assert.deepEqual(out, { columns: ["PreTaxCost", "ResourceGroup"], row_count: 1, rows: [{ PreTaxCost: 2, ResourceGroup: "rg-a" }] });
});

test("list_organizations keeps its output shape", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], { usage: async () => costResult([], []) });
  const server = makeFakeServer();
  registerTools(server, manager);
  const out = parseText(await server.call("list_organizations"));
  assert.deepEqual(out, [
    { key: "acme", label: "acme", subscriptionId: SUB_A, connected: true, subscriptionName: `Sub ${SUB_A.slice(0, 4)}`, state: "Enabled" },
  ]);
});
