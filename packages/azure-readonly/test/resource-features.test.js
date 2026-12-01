import { test } from "node:test";
import assert from "node:assert/strict";
import { AzureRestError } from "../src/errors.js";
import { collectSourceSnapshot } from "../src/source.js";
import { AI_ID, cliOrg, costResult, fastSettings, fakeGraph, fakeMonitor, fakeRest, httpError, makeManager, SUB_A, SUB_B, timeseries, VM_ID } from "./helpers.js";

const NOW = new Date("2026-11-18T12:00:00Z");
const DAY = 86400000;
const NO_TAG = { costTag: null, keyVaultExclude: null };
const usage = async () => costResult(["PreTaxCost"], []);

function only(snapshot, metric) {
  return snapshot.series.filter((series) => series.metric === metric);
}

async function snapshot(manager, from = "2026-11-01", to = "2026-11-30", settings = NO_TAG) {
  return collectSourceSnapshot(manager, { from, to }, NOW, fastSettings(settings));
}

function build(org, clients, subscriptions = [SUB_A]) {
  return makeManager([cliOrg("acme", subscriptions, org)], { usage, clients: () => clients });
}

function expSeconds(days) {
  return Math.floor((NOW.getTime() + days * DAY + DAY / 2) / 1000);
}

function secretItem(name, attributes, vault = "kv-one") {
  return { id: `https://${vault}.vault.azure.net/secrets/${name}/0123456789abcdef`, attributes, value: "must-never-appear", contentType: "x", tags: { a: "b" } };
}

test("secret series carry days to expiry per secret name, never values", async () => {
  const items = [
    secretItem("db-password", { enabled: true, exp: expSeconds(10) }),
    secretItem("old-token", { enabled: true, exp: expSeconds(-3) }),
    secretItem("far-away", { enabled: true, exp: expSeconds(200) }),
    secretItem("no-expiry", { enabled: true }),
    secretItem("disabled-soon", { enabled: false, exp: expSeconds(5) }),
    secretItem("tmp-skip", { enabled: true, exp: expSeconds(1) }),
    { id: "not a url", attributes: {} },
    { id: "https://kv-one.vault.azure.net/keys/not-a-secret", attributes: {} },
    { attributes: {} },
  ];
  const rest = fakeRest(async () => ({ items, truncated: false }));
  const { manager } = build({ keyVaults: ["kv-one"] }, { rest });
  const result = await snapshot(manager, "2026-11-01", "2026-11-30", { costTag: null, keyVaultExclude: /^tmp-/i });
  const days = only(result, "secret_days_to_expiry");
  assert.deepEqual(
    days.map((series) => series.dimensions.secret).sort(),
    ["db-password", "disabled-soon", "far-away", "no-expiry", "old-token"]
  );
  const byName = Object.fromEntries(days.map((series) => [series.dimensions.secret, series.points[0]]));
  assert.deepEqual(byName["db-password"], { from: "2026-11-18", to: "2026-11-18", value: 10, completeness: "complete" });
  assert.equal(byName["old-token"].value, -3);
  assert.equal(byName["no-expiry"].value, null);
  assert.equal(byName["no-expiry"].completeness, "unknown");
  assert.deepEqual(days[0].dimensions, { organization: "acme", vault: "kv-one", secret: days[0].dimensions.secret });
  assert.equal(days[0].unit, "days");
  const count = only(result, "secrets_expiring_30d")[0];
  assert.deepEqual(count.dimensions, { organization: "acme", vault: "kv-one" });
  assert.equal(count.points[0].value, 2);
  assert.equal(count.points[0].completeness, "complete");
  assert.doesNotMatch(JSON.stringify(result), /must-never-appear|0123456789abcdef/);
  const paged = rest.calls.find((call) => call.method === "PAGED");
  assert.match(paged.url, /^https:\/\/kv-one\.vault\.azure\.net\/secrets\?api-version=2025-07-01&maxresults=25$/);
});

test("secret listing failures keep the count unknown and name the missing role", async () => {
  const rest = fakeRest(async (_method, url) => {
    if (url.includes("kv-bad")) throw new AzureRestError("permission denied (keyvault)", 403);
    return { items: [secretItem("a", { enabled: true, exp: expSeconds(2) })], truncated: true };
  });
  const { manager } = build({ keyVaults: ["kv-bad", "kv-one"] }, { rest });
  const result = await snapshot(manager);
  const counts = only(result, "secrets_expiring_30d");
  const bad = counts.find((series) => series.dimensions.vault === "kv-bad");
  assert.deepEqual(bad.points[0], { from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" });
  assert.ok(result.notes.some((note) => note.includes("key vault kv-bad secrets unavailable: permission denied (keyvault) (missing role: Key Vault Reader)")));
  const good = counts.find((series) => series.dimensions.vault === "kv-one");
  assert.equal(good.points[0].completeness, "partial");
  assert.ok(result.notes.some((note) => note.includes("key vault kv-one secret list truncated")));
});

test("secrets are skipped without config, without a rest client, off the primary subscription or outside the period", async () => {
  const rest = fakeRest(async () => ({ items: [], truncated: false }));
  const none = build({}, { rest });
  assert.equal(only(await snapshot(none.manager), "secrets_expiring_30d").length, 0);
  const noRest = build({ keyVaults: ["kv-one"] }, {});
  assert.equal(only(await snapshot(noRest.manager), "secrets_expiring_30d").length, 0);
  const past = build({ keyVaults: ["kv-one"] }, { rest });
  assert.equal(only(await snapshot(past.manager, "2026-09-01", "2026-09-30"), "secrets_expiring_30d").length, 0);
  const second = build({ keyVaults: ["kv-one"] }, { rest }, [SUB_A, SUB_B]);
  assert.equal(only(await snapshot(second.manager), "secrets_expiring_30d").length, 1);
  assert.equal(rest.calls.filter((call) => call.method === "PAGED" && call.url.includes(".vault.azure.net")).length, 1);
});

const ADVISOR_ROWS = [
  { category: "Cost", impact: "High", title: "Right-size VM" },
  { category: "Cost", impact: "Low", title: "Delete unused disk" },
  { category: "Security", impact: "Medium", title: "Enable MFA" },
  { category: "", impact: "", title: "" },
];
const HEALTH_ROWS = [
  { id: `${VM_ID}/providers/Microsoft.ResourceHealth/availabilityStatuses/current`, state: "Available" },
  { id: "/subscriptions/x/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm2/providers/Microsoft.ResourceHealth/availabilityStatuses/current", state: "Degraded" },
  { id: "/short", state: "" },
];

test("advisor and resource health emit zero-filled counts from Resource Graph", async () => {
  const graph = fakeGraph(async (request) => {
    if (request.query.startsWith("advisorresources")) return { data: ADVISOR_ROWS, resultTruncated: "false" };
    if (request.query.startsWith("healthresources")) return { data: HEALTH_ROWS, resultTruncated: "true" };
    return { data: [] };
  });
  const { manager } = build({}, { resourceGraph: graph });
  const result = await snapshot(manager);
  const advisor = Object.fromEntries(only(result, "advisor_recommendations").map((series) => [series.dimensions.category, series.points[0].value]));
  assert.deepEqual(advisor, { Cost: 2, Security: 1, HighAvailability: 0, Performance: 0, OperationalExcellence: 0, other: 1 });
  assert.equal(only(result, "advisor_recommendations")[0].points[0].completeness, "complete");
  const health = Object.fromEntries(only(result, "resource_health_resources").map((series) => [series.dimensions.state, series.points[0]]));
  assert.equal(health.Available.value, 1);
  assert.equal(health.Degraded.value, 1);
  assert.equal(health.Unavailable.value, 0);
  assert.equal(health.Unknown.value, 0);
  assert.equal(health.other.value, 1);
  assert.equal(health.Available.completeness, "partial");
  const request = graph.calls.find((call) => call.query.startsWith("advisorresources"));
  assert.deepEqual(request.subscriptions, [SUB_A]);
});

test("advisor and resource health failures become unknown series and notes naming Reader", async () => {
  const graph = fakeGraph(async () => {
    throw httpError(403);
  });
  const { manager } = build({}, { resourceGraph: graph });
  const result = await snapshot(manager);
  for (const metric of ["advisor_recommendations", "resource_health_resources"]) {
    for (const series of only(result, metric)) {
      assert.equal(series.points[0].value, null);
      assert.equal(series.points[0].completeness, "unknown");
    }
  }
  assert.ok(result.notes.some((note) => note.includes("advisor recommendations unavailable: permission denied (advisor) (missing role: Reader)")));
  assert.ok(result.notes.some((note) => note.includes("resource health unavailable: permission denied (resource health) (missing role: Reader)")));
  const past = await snapshot(manager, "2026-09-01", "2026-09-30");
  assert.equal(only(past, "advisor_recommendations").length, 0);
});

function quotaRest(overrides = {}) {
  return fakeRest(async (_method, url) => {
    if (overrides[url]) return overrides[url]();
    if (url.includes("Microsoft.Compute")) {
      return {
        status: 200,
        body: {
          value: [
            { name: { value: "standardBSFamily", localizedValue: "Standard BS Family vCPUs" }, currentValue: 2, limit: 10 },
            { name: { value: "unused" }, currentValue: 0, limit: 10 },
            { name: { value: "nolimit" }, currentValue: 1, limit: 0 },
            { name: { localizedValue: "Localized only" }, currentValue: 1, limit: 4 },
            { currentValue: 1, limit: 2 },
            { name: { value: "textual" }, currentValue: "1", limit: "2" },
          ],
        },
      };
    }
    return { status: 200, body: { value: [{ name: { value: "OpenAI.Standard.gpt-x" }, currentValue: 85, limit: 100 }] } };
  });
}

const QUOTA_GRAPH = fakeGraph(async (request) => ({
  data: request.query.includes("virtualmachines")
    ? [{ id: VM_ID, name: "k3s-vm", location: "brazilsouth" }]
    : [{ id: AI_ID, name: "aif-main", location: "eastus2" }],
}));

test("quota series report percent used per quota and region, warning at 80 percent", async () => {
  const rest = quotaRest();
  const { manager } = build({}, { rest, resourceGraph: QUOTA_GRAPH });
  const result = await snapshot(manager);
  const quotas = only(result, "quota_used_percent");
  const labels = quotas.map((series) => `${series.dimensions.provider}/${series.dimensions.region}/${series.dimensions.quota}`).sort();
  assert.deepEqual(labels, [
    "cognitiveservices/eastus2/OpenAI.Standard.gpt-x",
    "compute/brazilsouth/Localized only",
    "compute/brazilsouth/standardBSFamily",
  ]);
  const bs = quotas.find((series) => series.dimensions.quota === "standardBSFamily");
  assert.equal(bs.unit, "percent");
  assert.deepEqual(bs.points[0], { from: "2026-11-18", to: "2026-11-18", value: 20, completeness: "complete" });
  assert.ok(result.notes.some((note) => note.includes("quota cognitiveservices/eastus2/OpenAI.Standard.gpt-x at 85% of the limit")));
  assert.equal(result.notes.some((note) => note.includes("standardBSFamily at")), false);
  assert.match(rest.calls.find((call) => call.url.includes("Microsoft.Compute")).url, /\/subscriptions\/1111.*\/providers\/Microsoft\.Compute\/locations\/brazilsouth\/usages\?api-version=2025-04-01$/);
  assert.match(rest.calls.find((call) => call.url.includes("CognitiveServices")).url, /locations\/eastus2\/usages\?api-version=2024-10-01$/);
});

test("quota failures are notes naming the role and a response without a body is empty", async () => {
  const forbidden = quotaRest({
    [`https://management.azure.com/subscriptions/${SUB_A}/providers/Microsoft.Compute/locations/brazilsouth/usages?api-version=2025-04-01`]: () => {
      throw new AzureRestError("permission denied (compute usages)", 403);
    },
    [`https://management.azure.com/subscriptions/${SUB_A}/providers/Microsoft.CognitiveServices/locations/eastus2/usages?api-version=2024-10-01`]: () => ({ status: 200, body: null }),
  });
  const { manager } = build({}, { rest: forbidden, resourceGraph: QUOTA_GRAPH });
  const result = await snapshot(manager);
  assert.equal(only(result, "quota_used_percent").length, 0);
  assert.ok(result.notes.some((note) => note.includes("compute quotas in brazilsouth unavailable: permission denied (compute usages) (missing role: Reader)")));
});

test("quota location discovery failures are notes and past periods are skipped", async () => {
  const graph = fakeGraph(async () => {
    throw httpError(500);
  });
  const { manager } = build({}, { rest: quotaRest(), resourceGraph: graph });
  const result = await snapshot(manager);
  assert.ok(result.notes.some((note) => note.includes("compute quota locations unavailable: azure error 500")));
  const past = await snapshot(manager, "2026-09-01", "2026-09-30");
  assert.equal(only(past, "quota_used_percent").length, 0);
});

function aiMonitor({ definitions, tokens, requests, seen } = {}) {
  return fakeMonitor({
    definitions: definitions ?? { [AI_ID]: ["ProcessedPromptTokens", "GeneratedTokens", "TokenTransaction", "AzureOpenAIRequests", "Other"] },
    metrics: async (_uri, options) => {
      seen?.push(options);
      if (options.metricnames === "AzureOpenAIRequests") return { value: requests ?? [] };
      return { value: tokens ?? [] };
    },
  });
}

const D16 = "2026-11-16T00:00:00Z";
const D17 = "2026-11-17T00:00:00Z";
const D18 = "2026-11-18T00:00:00Z";
const AI_GRAPH = fakeGraph(async () => ({ data: [{ id: AI_ID, name: "aif-main", location: "brazilsouth" }] }));

test("AI usage emits daily tokens, requests and 429 per deployment", async () => {
  const seen = [];
  const monitor = aiMonitor({
    seen,
    tokens: [
      { name: { value: "ProcessedPromptTokens" }, timeseries: [timeseries({ ModelDeploymentName: "gpt-x" }, [{ timeStamp: D16, total: 100 }, { timeStamp: D17, total: 200 }, { total: 9 }])] },
      { name: { value: "GeneratedTokens" }, timeseries: [timeseries({ ModelDeploymentName: "gpt-x" }, [{ timeStamp: D16, total: 10 }])] },
      { name: { value: "TokenTransaction" }, timeseries: [timeseries({}, [{ timeStamp: D18, total: 1 }])] },
    ],
    requests: [
      {
        name: { value: "AzureOpenAIRequests" },
        timeseries: [
          timeseries({ ModelDeploymentName: "gpt-x", StatusCode: "200" }, [{ timeStamp: D16, total: 50 }, { timeStamp: D17, total: 40 }, { timeStamp: D18 }]),
          timeseries({ ModelDeploymentName: "gpt-x", StatusCode: "429" }, [{ timeStamp: D16, total: 5 }]),
        ],
      },
    ],
  });
  const { manager } = build({}, { monitor, resourceGraph: AI_GRAPH });
  const result = await snapshot(manager, "2026-11-16", "2026-11-18");
  const dims = { organization: "acme", subscriptionId: SUB_A, account: "aif-main", deployment: "gpt-x" };
  const prompt = only(result, "ai_tokens_prompt")[0];
  assert.deepEqual(prompt.dimensions, dims);
  assert.equal(prompt.unit, "count");
  assert.deepEqual(prompt.points.map((p) => [p.from, p.value, p.completeness]), [
    ["2026-11-16", 100, "complete"],
    ["2026-11-17", 200, "complete"],
    ["2026-11-18", null, "unknown"],
  ]);
  assert.deepEqual(only(result, "ai_tokens_completion")[0].points.map((p) => p.value), [10, null, null]);
  const total = only(result, "ai_tokens_total")[0];
  assert.equal(total.dimensions.deployment, "*");
  assert.deepEqual(total.points.map((p) => [p.value, p.completeness]), [[null, "unknown"], [null, "unknown"], [1, "partial"]]);
  assert.deepEqual(only(result, "ai_requests")[0].points.map((p) => p.value), [55, 40, null]);
  assert.deepEqual(only(result, "ai_requests_429")[0].points.map((p) => p.value), [5, 0, null]);
  assert.equal(seen[0].aggregation, "Total");
  assert.equal(seen[0].interval, "P1D");
  assert.equal(seen[0].timespan, "2026-11-16T00:00:00Z/2026-11-19T00:00:00Z");
  assert.equal(seen[0].filter, "ModelDeploymentName eq '*'");
  assert.equal(seen[0].metricnames, "ProcessedPromptTokens,GeneratedTokens,TokenTransaction");
  assert.equal(seen[1].filter, "ModelDeploymentName eq '*' and StatusCode eq '*'");
});

test("AI usage handles requests without a deployment split, unknown metrics and missing metric names", async () => {
  const monitor = aiMonitor({
    requests: [
      { name: { value: "AzureOpenAIRequests" }, timeseries: [timeseries({}, [{ timeStamp: D16, total: 3 }])] },
      { timeseries: [] },
    ],
    tokens: [{ name: { value: "ProcessedPromptTokens" } }, {}],
  });
  const { manager } = build({}, { monitor, resourceGraph: AI_GRAPH });
  const result = await snapshot(manager, "2026-11-16", "2026-11-18");
  assert.equal(only(result, "ai_requests")[0].dimensions.deployment, "*");
  assert.equal(only(result, "ai_tokens_prompt").length, 0);
});

test("AI usage notes accounts exposing none of the expected metrics and metric failures", async () => {
  const none = aiMonitor({ definitions: { [AI_ID]: ["Other"] } });
  const empty = build({}, { monitor: none, resourceGraph: AI_GRAPH });
  const first = await snapshot(empty.manager);
  assert.ok(first.notes.some((note) => note.includes("ai account aif-main exposes none of the expected metrics")));

  const denied = aiMonitor({ definitions: { [AI_ID]: httpError(403) } });
  const forbidden = build({}, { monitor: denied, resourceGraph: AI_GRAPH });
  const second = await snapshot(forbidden.manager);
  assert.ok(second.notes.some((note) => note.includes("ai metrics for aif-main unavailable: permission denied (metrics) (missing role: Monitoring Reader)")));
  assert.doesNotMatch(JSON.stringify(second.notes), /secret body text/);
});

test("metrics are limited to the last 31 days and skipped for periods in the future", async () => {
  const seen = [];
  const monitor = aiMonitor({ seen });
  const { manager } = build({}, { monitor, resourceGraph: AI_GRAPH });
  const result = await snapshot(manager, "2026-08-01", "2026-11-30");
  assert.ok(result.notes.some((note) => note.includes("ai metrics limited to the last 31 days")));
  assert.equal(seen[0].timespan, "2026-10-19T00:00:00Z/2026-11-19T00:00:00Z");
  const future = await snapshot(manager, "2026-12-01", "2026-12-31");
  assert.equal(only(future, "ai_requests").length, 0);
  const noMonitor = build({}, { resourceGraph: AI_GRAPH });
  assert.equal((await snapshot(noMonitor.manager)).notes.some((note) => note.includes("ai ")), false);
});

test("AI resources resolve configured ids and names against the subscription", async () => {
  const otherId = `/subscriptions/${SUB_B}/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/elsewhere`;
  const monitor = aiMonitor({ definitions: { [AI_ID]: ["AzureOpenAIRequests"] } });
  const graph = fakeGraph(async () => ({ data: [{ id: AI_ID, name: "aif-main", location: "brazilsouth" }, { name: "no-id" }] }));
  const { manager } = build({ aiResources: [AI_ID, otherId, "AIF-MAIN", "ghost"] }, { monitor, resourceGraph: graph });
  const result = await snapshot(manager);
  assert.ok(result.notes.some((note) => note.includes('ai "ghost" not found in the subscription')));
  assert.equal(monitor.calls.definitions.length, 1);
  assert.equal(graph.calls.filter((call) => call.query.includes("cognitiveservices")).length, 1);
});

test("configured resource ids work without Resource Graph and when discovery fails", async () => {
  const monitor = aiMonitor({ definitions: { [AI_ID]: ["AzureOpenAIRequests"] } });
  const noGraph = build({ aiResources: [AI_ID] }, { monitor });
  await snapshot(noGraph.manager);
  assert.equal(monitor.calls.definitions[0], AI_ID);
  const failing = fakeGraph(async () => {
    throw httpError(500);
  });
  const byId = build({ aiResources: [AI_ID] }, { monitor, resourceGraph: failing });
  const ok = await snapshot(byId.manager);
  assert.equal(ok.notes.some((note) => note.includes("ai usage")), false);
  const byName = build({ aiResources: ["aif-main"] }, { monitor, resourceGraph: failing });
  const bad = await snapshot(byName.manager);
  assert.ok(bad.notes.some((note) => note.includes("ai resource discovery unavailable: azure error 500")));
  const discovery = build({}, { monitor, resourceGraph: failing });
  assert.ok((await snapshot(discovery.manager)).notes.some((note) => note.includes("ai resource discovery unavailable")));
});

test("VM metrics emit daily average and maximum for the supported metrics only", async () => {
  const seen = [];
  const monitor = fakeMonitor({
    definitions: { [VM_ID]: ["Percentage CPU", "Available Memory Bytes", "CPU Credits Remaining", "Other"] },
    metrics: async (_uri, options) => {
      seen.push(options);
      return {
        value: [
          { name: { value: "Percentage CPU" }, timeseries: [timeseries({}, [{ timeStamp: D17, average: 12.5, maximum: 80 }, { timeStamp: D18, average: 20 }])] },
          { name: { value: "Available Memory Bytes" }, timeseries: [] },
          { name: { value: "CPU Credits Remaining" }, timeseries: [timeseries({}, [{ timeStamp: D17, average: 100, maximum: 120 }])] },
        ],
      };
    },
  });
  const graph = fakeGraph(async () => ({ data: [{ id: VM_ID, name: "k3s-vm", location: "brazilsouth" }] }));
  const { manager } = build({}, { monitor, resourceGraph: graph });
  const result = await snapshot(manager, "2026-11-17", "2026-11-18");
  const cpu = only(result, "vm_cpu_percent");
  assert.deepEqual(cpu.map((series) => series.dimensions.stat), ["avg", "max"]);
  assert.deepEqual(cpu[0].dimensions, { organization: "acme", subscriptionId: SUB_A, vm: "k3s-vm", stat: "avg" });
  assert.equal(cpu[0].unit, "percent");
  assert.deepEqual(cpu[0].points.map((p) => [p.value, p.completeness]), [[12.5, "complete"], [20, "partial"]]);
  assert.deepEqual(cpu[1].points.map((p) => p.value), [80, null]);
  assert.deepEqual(only(result, "vm_memory_available_bytes")[0].points.map((p) => p.value), [null, null]);
  assert.equal(only(result, "vm_cpu_credits_remaining")[0].points[0].value, 100);
  assert.equal(only(result, "vm_disk_read_bytes").length, 0);
  assert.equal(seen[0].aggregation, "Average,Maximum");
  assert.equal(seen[0].metricnames, "Percentage CPU,Available Memory Bytes,CPU Credits Remaining");
  assert.equal(seen[0].filter, undefined);
});

test("VM metrics note missing metrics and failures, and use configured names", async () => {
  const monitor = fakeMonitor({ definitions: { [VM_ID]: ["Other"] } });
  const graph = fakeGraph(async () => ({ data: [{ id: VM_ID, name: "k3s-vm", location: "brazilsouth" }] }));
  const { manager } = build({ vms: ["k3s-vm"] }, { monitor, resourceGraph: graph });
  const result = await snapshot(manager);
  assert.ok(result.notes.some((note) => note.includes("vm k3s-vm exposes none of the expected metrics")));
  const failing = fakeMonitor({ definitions: { [VM_ID]: httpError(500) } });
  const second = build({}, { monitor: failing, resourceGraph: graph });
  assert.ok((await snapshot(second.manager)).notes.some((note) => note.includes("vm metrics for k3s-vm unavailable: azure error 500")));
});
