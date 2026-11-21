import { test } from "node:test";
import assert from "node:assert/strict";
import { AzureRestError } from "../src/errors.js";
import { registerSourceTools } from "../src/source-tools.js";
import { collectSourceHealth } from "../src/source.js";
import { withRetry } from "../src/util.js";
import { AI_ID, cliOrg, costResult, fakeGraph, fakeMonitor, fakeRest, httpError, makeFakeServer, makeManager, parseText, SUB_A, SUB_B, timeseries, VM_ID } from "./helpers.js";

const NOW = new Date("2026-11-18T12:00:00Z");
const SETTINGS = { costTag: "project", keyVaultExclude: null };

function toolServer(org, behaviours) {
  const { manager, calls } = makeManager([cliOrg("acme", [SUB_A, SUB_B], org)], behaviours);
  const server = makeFakeServer();
  registerSourceTools(server, manager, { now: () => NOW, settings: SETTINGS });
  return { server, calls };
}

test("get_cost_breakdown groups by tag in addition to dimensions and enforces the API limit", async () => {
  const { server, calls } = toolServer({}, {
    usage: async () => costResult(["PreTaxCost", "TagKey", "TagValue", "Currency"], [[3, "project", "maple-kit", "BRL"]]),
  });
  const out = parseText(
    await server.call("get_cost_breakdown", {
      organization: "acme",
      from: "2026-10-01",
      to: "2026-10-31",
      granularity: "None",
      costType: "ActualCost",
      groupBy: ["ServiceName"],
      groupByTag: "project",
    })
  );
  assert.deepEqual(calls.usage[0].definition.dataset.grouping, [
    { name: "ServiceName", type: "Dimension" },
    { name: "project", type: "TagKey" },
  ]);
  assert.equal(out.rows[0].TagValue, "maple-kit");
  const tagOnly = await server.call("get_cost_breakdown", { organization: "acme", from: "2026-10-01", to: "2026-10-31", granularity: "None", costType: "ActualCost", groupByTag: "project" });
  assert.equal(tagOnly.isError, undefined);
  assert.deepEqual(calls.usage[1].definition.dataset.grouping, [{ name: "project", type: "TagKey" }]);
  const tooMany = await server.call("get_cost_breakdown", {
    organization: "acme",
    from: "2026-10-01",
    to: "2026-10-31",
    granularity: "None",
    costType: "ActualCost",
    groupBy: ["ServiceName", "Meter"],
    groupByTag: "project",
  });
  assert.equal(tooMany.isError, true);
  assert.match(tooMany.content[0].text, /at most 2 groupings/);
  const dimensionsOnly = await server.call("get_cost_breakdown", { organization: "acme", from: "2026-10-01", to: "2026-10-31", granularity: "None", costType: "ActualCost", groupBy: ["ServiceName"] });
  assert.equal(dimensionsOnly.isError, undefined);
  assert.deepEqual(calls.usage[2].definition.dataset.grouping, [{ name: "ServiceName", type: "Dimension" }]);
});

test("get_credit_status explains the missing configuration or returns the estimate", async () => {
  const unconfigured = toolServer({}, { usage: async () => costResult(["PreTaxCost"], []) });
  const hint = parseText(await unconfigured.server.call("get_credit_status", { organization: "acme" }));
  assert.equal(hint.configured, false);
  assert.match(hint.hint, /AZURE_ACME_CREDIT_END/);

  const { server } = toolServer(
    { credit: { start: "2026-08-01", end: "2026-11-29", initial: 1000, currency: "BRL" } },
    {
      usage: async () =>
        costResult(["PreTaxCost", "BillingMonth", "Currency"], ["2026-08", "2026-09", "2026-10", "2026-11"].map((month) => [100, `${month}-01T00:00:00`, "BRL"])),
    }
  );
  const out = parseText(await server.call("get_credit_status", { organization: "acme" }));
  assert.equal(out.configured, true);
  assert.equal(out.subscriptionId, SUB_A);
  assert.equal(out.daysRemaining, 11);
  assert.equal(out.consumed, 400);
  assert.equal(out.remaining, 600);
  assert.equal(out.currency, "BRL");
  const unknown = await server.call("get_credit_status", { organization: "nope" });
  assert.equal(unknown.isError, true);
});

test("list_expiring_secrets lists metadata only and reports per vault failures with the role", async () => {
  const exp = Math.floor((NOW.getTime() + 5 * 86400000) / 1000);
  const rest = fakeRest(async (_method, url) => {
    if (url.includes("kv-bad")) throw new AzureRestError("permission denied (keyvault)", 403);
    if (url.includes("kv-weird")) throw new Error("boom");
    return {
      items: [
        { id: "https://kv-one.vault.azure.net/secrets/soon", attributes: { enabled: true, exp }, value: "never" },
        { id: "https://kv-one.vault.azure.net/secrets/sooner", attributes: { enabled: true, exp: exp - 86400 } },
        { id: "https://kv-one.vault.azure.net/secrets/later", attributes: { enabled: true, exp: exp + 40 * 86400 } },
        { id: "https://kv-one.vault.azure.net/secrets/none", attributes: { enabled: true } },
      ],
      truncated: false,
    };
  });
  const { server } = toolServer({ keyVaults: ["kv-one", "kv-bad", "kv-weird"] }, { usage: async () => costResult([], []), clients: () => ({ rest }) });
  const out = parseText(await server.call("list_expiring_secrets", { organization: "acme", withinDays: 30 }));
  assert.equal(out.vaults.length, 3);
  const one = out.vaults.find((vault) => vault.vault === "kv-one");
  assert.deepEqual(one.expiring.map((secret) => secret.name), ["sooner", "soon"]);
  assert.equal(one.secretCount, 4);
  assert.equal(one.withoutExpiry, 1);
  assert.deepEqual(Object.keys(one.expiring[0]).sort(), ["daysToExpiry", "enabled", "expiresAt", "name"]);
  assert.doesNotMatch(JSON.stringify(out), /never/);
  const bad = out.vaults.find((vault) => vault.vault === "kv-bad");
  assert.deepEqual(bad, { vault: "kv-bad", error: "permission denied (keyvault)", missingRole: "Key Vault Reader" });
  assert.equal(out.vaults.find((vault) => vault.vault === "kv-weird").missingRole, undefined);
  const single = parseText(await server.call("list_expiring_secrets", { organization: "acme", vault: "kv-one", withinDays: 3650 }));
  assert.equal(single.vaults.length, 1);
  assert.equal(single.vaults[0].expiring.length, 3);
  const wrong = await server.call("list_expiring_secrets", { organization: "acme", vault: "kv-other", withinDays: 30 });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /not configured/);
  const none = toolServer({}, { usage: async () => costResult([], []) });
  assert.match(parseText(await none.server.call("list_expiring_secrets", { organization: "acme", withinDays: 30 })).hint, /AZURE_ACME_KEYVAULTS/);
});

test("get_cost_forecast returns the forecast method and completeness", async () => {
  const rest = fakeRest(async () => ({
    status: 200,
    body: { properties: { columns: [{ name: "PreTaxCost" }, { name: "Currency" }], rows: [[10, "BRL"], [5, "BRL"]] } },
  }));
  const { server } = toolServer({}, { usage: async () => costResult([], []), clients: () => ({ rest }) });
  const out = parseText(await server.call("get_cost_forecast", { organization: "acme" }));
  assert.equal(out.value, 15);
  assert.equal(out.method, "forecast");
  assert.equal(out.completeness, "partial");
  assert.equal(out.month, "2026-11");
  const empty = toolServer({}, { usage: async () => costResult(["PreTaxCost"], []) });
  const unknown = parseText(await empty.server.call("get_cost_forecast", { organization: "acme" }));
  assert.equal(unknown.value, null);
  assert.equal(unknown.completeness, "unknown");
  const wrongSub = await server.call("get_cost_forecast", { organization: "acme", subscriptionId: "3333" });
  assert.equal(wrongSub.isError, true);
  assert.match(wrongSub.content[0].text, /not declared/);
});

test("get_ai_usage and get_vm_metrics filter by account and VM name", async () => {
  const monitor = fakeMonitor({
    definitions: { [AI_ID]: ["AzureOpenAIRequests"], [VM_ID]: ["Percentage CPU"] },
    metrics: async (uri) => ({
      value: [
        uri === AI_ID
          ? { name: { value: "AzureOpenAIRequests" }, timeseries: [timeseries({ ModelDeploymentName: "gpt-x", StatusCode: "200" }, [{ timeStamp: "2026-11-17T00:00:00Z", total: 4 }])] }
          : { name: { value: "Percentage CPU" }, timeseries: [timeseries({}, [{ timeStamp: "2026-11-17T00:00:00Z", average: 3, maximum: 9 }])] },
      ],
    }),
  });
  const graph = fakeGraph(async (request) => ({
    data: request.query.includes("virtualmachines")
      ? [{ id: VM_ID, name: "k3s-vm", location: "brazilsouth" }, { id: VM_ID.replace("k3s-vm", "other"), name: "other", location: "brazilsouth" }]
      : [{ id: AI_ID, name: "aif-main", location: "eastus" }, { id: AI_ID.replace("aif-main", "aif-two"), name: "aif-two", location: "eastus" }],
  }));
  const { server } = toolServer({}, { usage: async () => costResult([], []), clients: () => ({ monitor, resourceGraph: graph }) });
  const ai = parseText(await server.call("get_ai_usage", { organization: "acme", from: "2026-11-16", to: "2026-11-18", account: "AIF-MAIN" }));
  assert.deepEqual([...new Set(ai.series.map((series) => series.dimensions.account))], ["aif-main"]);
  assert.equal(ai.series.find((series) => series.metric === "ai_requests").points[1].value, 4);
  const vm = parseText(await server.call("get_vm_metrics", { organization: "acme", from: "2026-11-16", to: "2026-11-18", vm: "k3s-vm" }));
  assert.deepEqual([...new Set(vm.series.map((series) => series.dimensions.vm))], ["k3s-vm"]);
  const all = parseText(await server.call("get_vm_metrics", { organization: "acme", from: "2026-11-16", to: "2026-11-18" }));
  assert.equal(new Set(all.series.map((series) => series.dimensions.vm)).size, 1);
  assert.ok(all.notes.some((note) => note.includes("vm other exposes none of the expected metrics")));
  const invalid = await server.call("get_ai_usage", { organization: "acme", from: "x", to: "y" });
  assert.equal(invalid.isError, true);
});

test("get_advisor_recommendations and get_resource_health return counts and allowlisted fields", async () => {
  const graph = fakeGraph(async (request) =>
    request.query.startsWith("advisorresources")
      ? { data: [{ category: "Cost", impact: "High", recommendationTypeId: "5d2a8c10-1b3e-4f6a-9c7d-2e8f0a1b3c4d", resourceType: "microsoft.compute/virtualmachines", resourceName: "k3s-vm", title: "free text" }, { category: "Security", impact: "Low", recommendationTypeId: "bad", resourceType: "a b", resourceName: "x y" }], resultTruncated: "false" }
      : { data: [{ id: `${VM_ID}/providers/Microsoft.ResourceHealth/availabilityStatuses/current`, state: "Unavailable" }] }
  );
  const { server } = toolServer({}, { usage: async () => costResult([], []), clients: () => ({ resourceGraph: graph }) });
  const advisor = parseText(await server.call("get_advisor_recommendations", { organization: "acme" }));
  assert.equal(advisor.counts.Cost, 1);
  assert.equal(advisor.counts.Performance, 0);
  assert.deepEqual(advisor.recommendations, [
    { category: "Cost", impact: "High", recommendationTypeId: "5d2a8c10-1b3e-4f6a-9c7d-2e8f0a1b3c4d", resourceType: "microsoft.compute/virtualmachines", resourceName: "k3s-vm" },
    { category: "Security", impact: "Low", recommendationTypeId: "other", resourceType: "other", resourceName: "(invalid name)" },
  ]);
  assert.doesNotMatch(JSON.stringify(advisor), /free text|title/);
  const cost = parseText(await server.call("get_advisor_recommendations", { organization: "acme", category: "cost" }));
  assert.deepEqual(cost.recommendations.map((item) => item.category), ["Cost"]);
  const health = parseText(await server.call("get_resource_health", { organization: "acme" }));
  assert.equal(health.counts.Unavailable, 1);
  assert.deepEqual(health.affected, [{ resourceType: "Microsoft.Compute/virtualMachines", name: "k3s-vm", state: "Unavailable" }]);
  assert.doesNotMatch(JSON.stringify(health), /subscriptions/);
});

test("get_quotas filters by percent and provider", async () => {
  const rest = fakeRest(async (_method, url) => ({
    status: 200,
    body: {
      value: url.includes("Compute")
        ? [{ name: { value: "bs" }, currentValue: 2, limit: 10 }, { name: { value: "zero" }, currentValue: 0, limit: 10 }]
        : [{ name: { value: "gpt" }, currentValue: 90, limit: 100 }],
    },
  }));
  const graph = fakeGraph(async (request) => ({
    data: request.query.includes("virtualmachines") ? [{ id: VM_ID, name: "k3s-vm", location: "brazilsouth" }] : [],
  }));
  const { server } = toolServer({}, { usage: async () => costResult([], []), clients: () => ({ rest, resourceGraph: graph }) });
  const all = parseText(await server.call("get_quotas", { organization: "acme", provider: "all", minPercent: 0 }));
  assert.deepEqual(all.quotas.map((quota) => quota.quota), ["bs"]);
  const located = parseText(await server.call("get_quotas", { organization: "acme", provider: "cognitiveservices", location: "EastUS", minPercent: 50 }));
  assert.deepEqual(located.quotas.map((quota) => [quota.quota, quota.percent, quota.region]), [["gpt", 90, "eastus"]]);
  const high = parseText(await server.call("get_quotas", { organization: "acme", provider: "compute", minPercent: 50 }));
  assert.deepEqual(high.quotas, []);
});

test("health reports per-feature availability with the missing role class and never changes ok", async () => {
  const rest = fakeRest(async (method, url) => {
    if (method === "POST") throw new AzureRestError("permission denied (cost forecast)", 403);
    if (url.includes("kv-bad")) throw new AzureRestError("permission denied (keyvault)", 403);
    if (url.includes("Microsoft.Compute")) throw new AzureRestError("rate limited", 429);
    return { status: 200, body: { value: [] } };
  });
  const graph = fakeGraph(async (request) => {
    if (request.query.startsWith("advisorresources")) throw httpError(403);
    if (request.query.startsWith("healthresources")) return { data: [] };
    return { data: [{ id: VM_ID, name: "k3s-vm", location: "brazilsouth" }] };
  });
  const monitor = fakeMonitor({ definitions: { [VM_ID]: httpError(403) } });
  const { manager } = makeManager([cliOrg("acme", [SUB_A, SUB_B], { keyVaults: ["kv-ok", "kv-bad"], credit: { start: null, end: "2026-11-29", initial: null, currency: null } })], {
    usage: async () => costResult(["PreTaxCost"], []),
    clients: () => ({ rest, resourceGraph: graph, monitor }),
  });
  const health = await collectSourceHealth(manager, NOW, SETTINGS);
  const key = (suffix) => health.details[`acme.${SUB_A}.feature.${suffix}`];
  assert.equal(health.ok, true);
  assert.equal(health.problems.length, 0);
  assert.equal(key("forecast"), "unavailable: permission denied (cost forecast)");
  assert.equal(key("forecast.role"), "Cost Management Reader");
  assert.equal(key("metrics"), "unavailable: permission denied (metrics)");
  assert.equal(key("metrics.role"), "Monitoring Reader");
  assert.equal(key("advisor"), "unavailable: permission denied (resourceGraph)");
  assert.equal(key("advisor.role"), "Reader");
  assert.equal(key("resourceHealth"), "available");
  assert.equal(key("quotas"), "unavailable: rate limited");
  assert.equal(key("quotas.role"), undefined);
  assert.equal(key("keyvault.kv-ok"), "available");
  assert.equal(key("keyvault.kv-bad"), "unavailable: permission denied (keyvault)");
  assert.equal(key("keyvault.kv-bad.role"), "Key Vault Reader");
  assert.equal(health.details[`acme.${SUB_B}.feature.keyvault.kv-ok`], undefined);
  assert.equal(health.details["acme.credit.configured"], true);
  assert.equal(health.details["acme.credit.daysRemaining"], 11);
  assert.equal(health.details["acme.credit.end"], "2026-11-29");
  for (const value of Object.values(health.details)) {
    assert.ok(["string", "number", "boolean"].includes(typeof value) || value === null);
  }
});

test("health marks unconfigured or unreachable features as off and sees an empty forecast", async () => {
  const rest = fakeRest(async (method) => ({ status: method === "POST" ? 204 : 200, body: null }));
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost"], []),
    clients: () => ({ rest }),
  });
  const health = await collectSourceHealth(manager, NOW, SETTINGS);
  const key = (suffix) => health.details[`acme.${SUB_A}.feature.${suffix}`];
  assert.equal(key("forecast"), "unavailable: no forecast data");
  assert.equal(key("metrics"), "off: monitor client unavailable");
  assert.equal(key("advisor"), "off: resource graph client unavailable");
  assert.equal(key("quotas"), "off: no located vm or ai resources found");
  assert.equal(key("keyvault"), "off: AZURE_ACME_KEYVAULTS not set");
  assert.equal(health.details["acme.credit.configured"], false);
  const bare = makeManager([cliOrg("acme", [SUB_A], { keyVaults: ["kv-one"], credit: { start: "2026-08-01", end: null, initial: null, currency: null } })], {
    usage: async () => costResult(["PreTaxCost"], []),
  });
  const noClients = await collectSourceHealth(bare.manager, NOW);
  assert.equal(noClients.details[`acme.${SUB_A}.feature.forecast`], "off: rest client unavailable");
  assert.equal(noClients.details[`acme.${SUB_A}.feature.quotas`], "off: rest client unavailable");
  assert.equal(noClients.details[`acme.${SUB_A}.feature.keyvault.kv-one`], "off: rest client unavailable");
  assert.equal(noClients.details["acme.credit.daysRemaining"], null);
  const graph = fakeGraph(async () => ({ data: [] }));
  const monitor = fakeMonitor({ definitions: {}, metrics: async () => ({ value: [] }) });
  const empty = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost"], []),
    clients: () => ({ monitor, resourceGraph: graph, rest }),
  });
  const noResources = await collectSourceHealth(empty.manager, NOW);
  assert.equal(noResources.details[`acme.${SUB_A}.feature.metrics`], "off: no vm or ai resources found");
});

test("health resolves an AI account when there is no VM and probes metrics and quotas with it", async () => {
  const graph = fakeGraph(async (request) => ({
    data: request.query.includes("cognitiveservices") ? [{ id: AI_ID, name: "aif-main", location: "eastus2" }] : [],
  }));
  const monitor = fakeMonitor({ definitions: { [AI_ID]: ["AzureOpenAIRequests"] } });
  const rest = fakeRest(async () => ({ status: 200, body: { value: [] } }));
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost"], []),
    clients: () => ({ monitor, resourceGraph: graph, rest }),
  });
  const health = await collectSourceHealth(manager, NOW);
  assert.equal(health.details[`acme.${SUB_A}.feature.metrics`], "available");
  assert.equal(health.details[`acme.${SUB_A}.feature.quotas`], "available");
  assert.match(rest.calls.find((call) => call.url.includes("CognitiveServices")).url, /locations\/eastus2\/usages/);
});

test("withRetry honors the Retry-After header exposed by the Azure SDK error response", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const pending = withRetry(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw Object.assign(new Error("Too many requests"), { statusCode: 429, response: { headers: { get: () => "7" } } });
    }
    if (attempts === 2) {
      throw Object.assign(new Error("Too many requests"), { statusCode: 429, response: { headers: { get: () => "oops" } } });
    }
    return "ok";
  });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(7000);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(10000);
  assert.equal(await pending, "ok");
  assert.equal(attempts, 3);
});

test("an unexpected collector failure becomes a class-only note and the other collectors still run", async () => {
  const { runCollectors } = await import("../src/features.js");
  const { createMemo } = await import("../src/series-util.js");
  const ctx = {
    org: "acme",
    label: `acme/${SUB_A}`,
    subscriptionId: SUB_A,
    isPrimary: true,
    config: {},
    clients: { costManagement: {} },
    fromDate: new Date("2026-11-01T00:00:00Z"),
    toDate: new Date("2026-11-30T00:00:00Z"),
    now: NOW,
    todayKey: "2026-11-18",
    memo: createMemo(),
  };
  const result = await runCollectors(ctx);
  assert.ok(result.notes.some((note) => note === `acme/${SUB_A}: cost by tag unavailable: azure error`));
  assert.doesNotMatch(JSON.stringify(result.notes), /Cannot read/);
});

test("health blames Reader for Resource Graph discovery failures and reports 401 as unauthorized", async () => {
  const graph = fakeGraph(async () => {
    throw httpError(403);
  });
  const rest = fakeRest(async () => ({ status: 200, body: { value: [] } }));
  const monitor = fakeMonitor({ definitions: {} });
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost"], []),
    clients: () => ({ rest, resourceGraph: graph, monitor }),
  });
  const health = await collectSourceHealth(manager, NOW);
  const key = (suffix) => health.details[`acme.${SUB_A}.feature.${suffix}`];
  assert.equal(key("metrics"), "unavailable: permission denied (resourceGraph)");
  assert.equal(key("metrics.role"), "Reader");
  assert.equal(key("quotas"), "unavailable: permission denied (resourceGraph)");
  assert.equal(key("quotas.role"), "Reader");

  const unauthorized = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost"], []),
    clients: () => ({
      rest: fakeRest(async (method) => {
        throw new AzureRestError("unauthorized", 401);
      }),
      resourceGraph: fakeGraph(async () => {
        throw httpError(401);
      }),
      monitor: fakeMonitor({ definitions: {} }),
    }),
  });
  const second = await collectSourceHealth(unauthorized.manager, NOW);
  assert.equal(second.details[`acme.${SUB_A}.feature.forecast`], "unavailable: unauthorized");
  assert.equal(second.details[`acme.${SUB_A}.feature.forecast.role`], undefined);
  assert.equal(second.details[`acme.${SUB_A}.feature.advisor`], "unavailable: unauthorized");
  assert.equal(second.details[`acme.${SUB_A}.feature.metrics`], "unavailable: unauthorized");
  assert.equal(second.details[`acme.${SUB_A}.feature.metrics.role`], undefined);
});
