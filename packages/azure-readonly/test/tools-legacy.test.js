import { test } from "node:test";
import assert from "node:assert/strict";
import { registerTools } from "../src/tools.js";
import { cliOrg, costResult, fastSettings, makeFakeServer, makeManager, parseText, SUB_A } from "./helpers.js";

const NOW = new Date("2026-11-18T12:00:00Z");
const RESOURCE_ID = `/subscriptions/${SUB_A}/resourceGroups/rg/providers/Microsoft.Web/sites/app`;
const SETTINGS = { costTag: null, costTagExplicit: false, keyVaultExclude: null };

async function* items(list) {
  for (const entry of list) yield entry;
}

function setup(overrides = {}) {
  const log = { graph: [], metrics: [], byId: [], usage: [] };
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async (_org, scope, definition) => {
      log.usage.push({ scope, definition });
      return overrides.usage ? overrides.usage(definition) : costResult(["PreTaxCost", "ResourceGroup"], [[1, "rg-a"]]);
    },
    clients: () => ({
      subscriptions: {
        subscriptions: {
          get: async () => ({ displayName: "Sub", state: "Enabled" }),
          list: () => items([{ subscriptionId: SUB_A, displayName: "Sub", state: "Enabled", tenantId: "tenant", extra: "dropped" }]),
        },
      },
      resourceGraph: {
        resources: async (request) => {
          log.graph.push(request);
          return overrides.graph ? overrides.graph(request) : { totalRecords: 2, count: 2, data: [{ name: "a" }, { name: "b" }] };
        },
      },
      resources: {
        resources: {
          getById: async (id, version) => {
            log.byId.push({ id, version });
            return { id, apiVersion: version };
          },
        },
        resourceGroups: {
          list: () => items([{ name: "rg", location: "brazilsouth", tags: { project: "x" }, properties: { provisioningState: "Succeeded" } }, { name: "bare" }]),
        },
      },
      monitor: {
        metricDefinitions: {
          list: () =>
            items([
              { name: { value: "Percentage CPU", localizedValue: "CPU" }, unit: "Percent", primaryAggregationType: "Average", supportedAggregationTypes: ["Average", "Maximum"], namespace: "ns" },
              { unit: "Count" },
            ]),
        },
        metrics: {
          list: async (uri, options) => {
            log.metrics.push({ uri, options });
            return {
              value: [
                {
                  name: { value: "Percentage CPU", localizedValue: "CPU" },
                  unit: "Percent",
                  timeseries: [{ metadatavalues: [], data: [{ timeStamp: "t", average: 1, total: 2, maximum: 3, minimum: 0, count: 4 }] }, {}],
                },
                {},
              ],
            };
          },
        },
      },
    }),
  });
  const server = makeFakeServer();
  registerTools(server, manager, { now: () => NOW, settings: fastSettings(SETTINGS) });
  return { server, log };
}

test("list_subscriptions keeps the id, name, state and tenant only", async () => {
  const { server } = setup();
  assert.deepEqual(parseText(await server.call("list_subscriptions", { org: "acme" })), [
    { id: SUB_A, name: "Sub", state: "Enabled", tenantId: "tenant" },
  ]);
});

test("query_resources runs the KQL on the main subscription and returns the counts", async () => {
  const { server, log } = setup();
  const out = parseText(await server.call("query_resources", { org: "acme", query: "Resources | project name" }));
  assert.deepEqual(out, { total_records: 2, count: 2, data: [{ name: "a" }, { name: "b" }] });
  assert.deepEqual(log.graph[0], { subscriptions: [SUB_A], query: "Resources | project name", options: { top: 100 } });
});

test("get_resource and list_resource_groups map the ARM responses", async () => {
  const { server, log } = setup();
  const resource = parseText(await server.call("get_resource", { org: "acme", resourceId: RESOURCE_ID, apiVersion: "2024-03-01" }));
  assert.deepEqual(resource, { id: RESOURCE_ID, apiVersion: "2024-03-01" });
  assert.deepEqual(log.byId, [{ id: RESOURCE_ID, version: "2024-03-01" }]);
  const groups = parseText(await server.call("list_resource_groups", { org: "acme" }));
  assert.deepEqual(groups[0], { name: "rg", location: "brazilsouth", tags: { project: "x" }, provisioningState: "Succeeded" });
  assert.equal(groups[1].name, "bare");
});

test("query_costs builds Usage queries for month to date, custom ranges, filters and the previous month", async () => {
  const { server, log } = setup();
  const base = { org: "acme", granularity: "None", groupBy: "ResourceGroup" };
  const mtd = parseText(await server.call("query_costs", { ...base, timeframe: "MonthToDate" }));
  assert.deepEqual(mtd, { columns: ["PreTaxCost", "ResourceGroup"], row_count: 1, rows: [{ PreTaxCost: 1, ResourceGroup: "rg-a" }] });
  assert.equal(log.usage[0].definition.timeframe, "MonthToDate");
  assert.equal(log.usage[0].scope, `subscriptions/${SUB_A}`);
  await server.call("query_costs", { ...base, timeframe: "Custom", startDate: "2026-10-01", endDate: "2026-10-31", groupBy: ["ServiceName", "Meter"], filterDimension: "ResourceGroup", filterValues: ["rg-a"] });
  const custom = log.usage[1].definition;
  assert.equal(custom.timeframe, "Custom");
  assert.equal(custom.timePeriod.from.toISOString(), "2026-10-01T00:00:00.000Z");
  assert.deepEqual(custom.dataset.grouping, [{ name: "ServiceName", type: "Dimension" }, { name: "Meter", type: "Dimension" }]);
  assert.deepEqual(custom.dataset.filter, { dimensions: { name: "ResourceGroup", operator: "In", values: ["rg-a"] } });
  await server.call("query_costs", { ...base, timeframe: "TheLastMonth", filterDimension: "ResourceGroup", filterValues: "rg-b" });
  const last = log.usage[2].definition;
  assert.equal(last.timeframe, "Custom");
  assert.equal(last.timePeriod.from.getUTCDate(), 1);
  assert.deepEqual(last.dataset.filter.dimensions.values, ["rg-b"]);
  await server.call("query_costs", { org: "acme", timeframe: "Custom", granularity: "Daily" });
  assert.equal(log.usage[3].definition.timePeriod, undefined);
  assert.equal(log.usage[3].definition.dataset.grouping, undefined);
});

test("top cost tools sort descending, tolerate missing costs and cap the list", async () => {
  const rows = [[5, "b"], [9, "a"], [null, "z"], [7, "c"]];
  const { server, log } = setup({ usage: () => costResult(["PreTaxCost", "ResourceGroup"], rows) });
  const groups = parseText(await server.call("get_cost_by_resource_group", { org: "acme", timeframe: "TheLastMonth", top: 3 }));
  assert.deepEqual(groups.top_resource_groups.map((row) => row.ResourceGroup), ["a", "c", "b"]);
  assert.equal(groups.timeframe, "TheLastMonth");
  assert.equal(log.usage[0].definition.dataset.grouping[0].name, "ResourceGroup");
  const services = parseText(await server.call("get_cost_by_service", { org: "acme", timeframe: "Custom", startDate: "2026-10-01", endDate: "2026-10-31", top: 1 }));
  assert.equal(services.top_services.length, 1);
  assert.equal(log.usage[1].definition.dataset.grouping[0].name, "ServiceName");
});

test("get_daily_costs asks for daily granularity with an optional grouping", async () => {
  const { server, log } = setup();
  const out = parseText(await server.call("get_daily_costs", { org: "acme", timeframe: "MonthToDate", groupBy: "ServiceName" }));
  assert.equal(out.granularity, "Daily");
  assert.equal(out.row_count, 1);
  assert.equal(log.usage[0].definition.dataset.granularity, "Daily");
  assert.equal(log.usage[0].definition.dataset.grouping[0].name, "ServiceName");
});

test("metric tools list definitions and map the timeseries", async () => {
  const { server, log } = setup();
  const definitions = parseText(await server.call("list_metric_definitions", { org: "acme", resourceUri: RESOURCE_ID }));
  assert.deepEqual(definitions[0], {
    name: "Percentage CPU",
    displayName: "CPU",
    unit: "Percent",
    aggregationType: "Average",
    supportedAggregations: ["Average", "Maximum"],
    namespace: "ns",
  });
  assert.equal(definitions[1].name, undefined);
  const metrics = parseText(await server.call("query_metrics", { org: "acme", resourceUri: RESOURCE_ID, metricNames: "Percentage CPU", timespan: "P1D", interval: "PT1H", aggregation: "Average" }));
  assert.equal(metrics[0].timeseries[0].data[0].average, 1);
  assert.deepEqual(metrics[0].timeseries[1].data, []);
  assert.deepEqual(log.metrics[0].options, { metricnames: "Percentage CPU", timespan: "P1D", interval: "PT1H", aggregation: "Average" });
  await server.call("query_metrics", { org: "acme", resourceUri: RESOURCE_ID, metricNames: "Percentage CPU", timespan: "P1D" });
  assert.deepEqual(log.metrics[1].options, { metricnames: "Percentage CPU", timespan: "P1D" });
});

test("list_vnets flattens subnets and peerings and tolerates missing arrays", async () => {
  const { server } = setup({
    graph: () => ({
      data: [
        {
          name: "vnet",
          resourceGroup: "rg",
          location: "brazilsouth",
          subscriptionId: SUB_A,
          addressSpace: ["10.0.0.0/16"],
          subnets: [{ name: "s1", properties: { addressPrefix: "10.0.0.0/24", networkSecurityGroup: { id: "/x/y/nsg-1" } } }],
          peerings: [{ name: "p1", properties: { remoteVirtualNetwork: { id: "/x/y/remote" }, peeringState: "Connected" } }],
        },
        { name: "bare" },
      ],
    }),
  });
  const vnets = parseText(await server.call("list_vnets", { org: "acme" }));
  assert.deepEqual(vnets[0].subnets, [{ name: "s1", addressPrefix: "10.0.0.0/24", nsg: "nsg-1" }]);
  assert.deepEqual(vnets[0].peerings, [{ name: "p1", remoteVnet: "remote", state: "Connected" }]);
  assert.deepEqual(vnets[1].subnets, []);
  assert.deepEqual(vnets[1].peerings, []);
});

test("list_vnets tolerates a response without data", async () => {
  const { server } = setup({ graph: () => ({}) });
  assert.deepEqual(parseText(await server.call("list_vnets", { org: "acme" })), []);
});
