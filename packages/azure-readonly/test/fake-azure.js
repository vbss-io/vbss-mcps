import { ClientManager, createClients } from "../src/client-manager.js";
import { createPacing } from "../src/cost-gate.js";
import { fakeClock, SUB_A, SUB_B } from "./helpers.js";

export const NOW = new Date("2026-11-18T12:00:00Z");
export const VAULT = "kv-main";
export const TENANT_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
export const TENANT_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const VM_ID = (sub) => `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/k3s-vm`;
const AI_ID = (sub) => `/subscriptions/${sub}/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/aif-main`;
const SERVICES = ["Virtual Machines", "Storage"];

function abortError() {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(abortError());
      },
      { once: true }
    );
  });
}

function hang(signal) {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    signal?.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}

function monthsBetween(from, to) {
  const months = [];
  let year = from.getUTCFullYear();
  let month = from.getUTCMonth();
  while (new Date(Date.UTC(year, month, 1)) <= to) {
    months.push(`${year}-${String(month + 1).padStart(2, "0")}`);
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return months;
}

function daysBetween(from, to) {
  const days = [];
  for (let at = new Date(from); at <= to; at = new Date(at.getTime() + 86400000)) days.push(at.toISOString().slice(0, 10));
  return days;
}

function costBody(definition, { sub, richOk }) {
  const aggregation = Object.keys(definition.dataset.aggregation);
  if (!richOk && aggregation.includes("CostUSD")) {
    return { status: 400, body: { error: { code: "BadRequest", message: "Invalid column 'CostUSD' in aggregation" } } };
  }
  const from = new Date(definition.timePeriod?.from ?? NOW);
  const to = new Date(definition.timePeriod?.to ?? NOW);
  const grouping = definition.dataset.grouping?.[0];
  const granularity = definition.dataset.granularity;
  const seed = sub === SUB_A ? 1 : 2;
  const groups = !grouping ? [null] : grouping.type === "TagKey" ? ["", `${grouping.name}$web`, `${grouping.name}$api`] : SERVICES;
  const columns = aggregation.includes("CostUSD")
    ? ["PreTaxCost", "CostUSD", "Cost", "CostInBillingCurrency"]
    : ["PreTaxCost"];
  const timeColumn = granularity === "Monthly" ? "BillingMonth" : granularity === "Daily" ? "UsageDate" : null;
  const rows = [];
  const buckets =
    granularity === "Monthly"
      ? monthsBetween(from, to).map((month) => `${month}-01T00:00:00`)
      : granularity === "Daily"
        ? daysBetween(from, to).map((day) => Number(day.replaceAll("-", "")))
        : [null];
  buckets.forEach((bucket, bucketIndex) => {
    groups.forEach((group, groupIndex) => {
      const value = (seed * 10 + bucketIndex + groupIndex + 1) / 4;
      const row = columns.map(() => value);
      if (timeColumn) row.push(bucket);
      if (grouping?.type === "TagKey") row.push(grouping.name, group);
      else if (grouping) row.push(group);
      row.push("USD");
      rows.push(row);
    });
  });
  const names = [...columns];
  if (timeColumn) names.push(timeColumn);
  if (grouping?.type === "TagKey") names.push("TagKey", "TagValue");
  else if (grouping) names.push("ServiceName");
  names.push("Currency");
  return {
    status: 200,
    body: { properties: { columns: names.map((name) => ({ name, type: "String" })), rows } },
  };
}

function forecastBody(body, { sub }) {
  if (sub === SUB_B) return { status: 204, body: null };
  const from = new Date(body.timePeriod.from);
  const to = new Date(body.timePeriod.to);
  const rows = daysBetween(from, to).map((day, index) => [3 + index / 10, Number(day.replaceAll("-", "")), "Forecast", "USD"]);
  return {
    status: 200,
    body: {
      properties: {
        columns: ["PreTaxCost", "UsageDate", "CostStatus", "Currency"].map((name) => ({ name, type: "String" })),
        rows,
      },
    },
  };
}

export const BUDGET_CONTACT = "owner.contact@example.test";

export function budgetItem(name, properties = {}) {
  return {
    id: `/subscriptions/x/providers/Microsoft.CostManagement/budgets/${name}`,
    name,
    type: "Microsoft.CostManagement/budgets",
    properties: {
      category: "Cost",
      amount: 100,
      timeGrain: "Monthly",
      timePeriod: { startDate: "2026-01-01T00:00:00Z", endDate: "2027-01-01T00:00:00Z" },
      currentSpend: { amount: 40, unit: "USD" },
      forecastSpend: { amount: 120, unit: "USD" },
      notifications: {
        actual80: { enabled: true, operator: "GreaterThan", threshold: 80, contactEmails: [BUDGET_CONTACT], contactRoles: ["Owner"] },
      },
      ...properties,
    },
  };
}

function budgetsBody(sub) {
  return { status: 200, body: { value: sub === SUB_A ? [budgetItem("monthly-cap")] : [] } };
}

function graphBody(query, sub) {
  const lower = query.toLowerCase();
  let data = [];
  if (lower.includes("microsoft.compute/virtualmachines")) data = [{ id: VM_ID(sub), name: "k3s-vm", location: "eastus" }];
  else if (lower.includes("microsoft.cognitiveservices/accounts")) data = sub === SUB_B ? [{ id: AI_ID(sub), name: "aif-main", location: "swedencentral" }] : [];
  else if (lower.includes("advisorresources")) {
    data = [
      { category: "Cost", impact: "High", recommendationTypeId: "11111111-2222-3333-4444-555555555555", resourceType: "microsoft.compute/virtualmachines", resourceName: "k3s-vm" },
      { category: "Security", impact: "Low", recommendationTypeId: "11111111-2222-3333-4444-555555555556", resourceType: "microsoft.storage/storageaccounts", resourceName: "store1" },
    ];
  } else if (lower.includes("healthresources")) {
    data = [
      { id: `${VM_ID(sub)}/providers/Microsoft.ResourceHealth/availabilityStatuses/current`, state: "Available" },
      { id: `${AI_ID(sub)}/providers/Microsoft.ResourceHealth/availabilityStatuses/current`, state: "Degraded" },
    ];
  }
  return { status: 200, body: { totalRecords: data.length, count: data.length, resultTruncated: "false", data } };
}

function metricsBody(url) {
  const names = (url.searchParams.get("metricnames") ?? "").split(",").filter(Boolean);
  const timespan = url.searchParams.get("timespan") ?? "";
  const [start, end] = timespan.split("/");
  const days = daysBetween(new Date(start), new Date(new Date(end).getTime() - 86400000));
  return {
    status: 200,
    body: {
      timespan,
      interval: "P1D",
      value: names.map((name, index) => ({
        id: "x",
        type: "Microsoft.Insights/metrics",
        name: { value: name, localizedValue: name },
        unit: "Count",
        timeseries: [
          {
            metadatavalues: url.searchParams.get("filter") ? [{ name: { value: "ModelDeploymentName" }, value: "gpt-main" }] : [],
            data: days.map((day, i) => ({ timeStamp: `${day}T00:00:00Z`, average: 10 + index + i, maximum: 20 + index + i, total: 100 + index + i })),
          },
        ],
      })),
    },
  };
}

function route({ method, url, bodyText, sub, options }) {
  const path = url.pathname;
  if (/^\/subscriptions\/[^/]+$/i.test(path)) {
    return {
      status: 200,
      body: {
        id: path,
        subscriptionId: sub,
        displayName: "Main",
        state: "Enabled",
        tenantId: sub === SUB_A ? TENANT_A : TENANT_B,
        subscriptionPolicies: { quotaId: "Sponsored_2016-01-01" },
      },
    };
  }
  if (/\/providers\/microsoft\.costmanagement\/query$/i.test(path)) return costBody(JSON.parse(bodyText), { sub, richOk: options.richOk ?? false });
  if (/\/providers\/microsoft\.costmanagement\/forecast$/i.test(path)) return forecastBody(JSON.parse(bodyText), { sub });
  if (/\/providers\/microsoft\.costmanagement\/budgets$/i.test(path)) return budgetsBody(sub);
  if (/\/providers\/microsoft\.resourcegraph\/resources$/i.test(path)) return graphBody(JSON.parse(bodyText).query, sub);
  if (/\/providers\/microsoft\.insights\/metricdefinitions$/i.test(path)) {
    const aiAccount = /cognitiveservices/i.test(path);
    const names = aiAccount ? ["ProcessedPromptTokens", "GeneratedTokens", "TokenTransaction", "AzureOpenAIRequests"] : ["Percentage CPU", "Network In Total"];
    return { status: 200, body: { value: names.map((value) => ({ name: { value } })) } };
  }
  if (/\/providers\/microsoft\.insights\/metrics$/i.test(path)) return metricsBody(url);
  if (/\/usages$/i.test(path)) {
    return { status: 200, body: { value: [{ name: { value: "standardDSv5Family", localizedValue: "DSv5" }, currentValue: 6, limit: 10 }] } };
  }
  if (url.hostname.endsWith(".vault.azure.net") && /\/secrets$/i.test(path)) {
    const exp = Math.floor(NOW.getTime() / 1000) + 10 * 86400;
    return {
      status: 200,
      body: {
        value: [
          { id: `https://${url.hostname}/secrets/db-password`, attributes: { enabled: true, exp } },
          { id: `https://${url.hostname}/secrets/api-key`, attributes: { enabled: true } },
        ],
      },
    };
  }
  return { status: 404, body: { error: { code: "NotFound", message: "no route" } } };
}

function subOf(url) {
  return /\/subscriptions\/([^/]+)/i.exec(url.pathname)?.[1] ?? null;
}

export function createFakeAzure(options = {}) {
  const { latencyMs = 0, override = null } = options;
  const state = { calls: [], inFlight: 0, peak: 0, aborted: 0, tokens: 0 };

  async function handle(method, rawUrl, bodyText, signal) {
    const url = new URL(rawUrl);
    const sub = subOf(url);
    state.inFlight += 1;
    state.peak = Math.max(state.peak, state.inFlight);
    state.calls.push({ method, path: url.pathname, host: url.hostname });
    try {
      const overridden = override ? await override({ method, url, bodyText, sub, signal, pause, hang }) : undefined;
      if (overridden) return overridden;
      if (latencyMs > 0) await pause(latencyMs, signal);
      return route({ method, url, bodyText, sub, options });
    } catch (error) {
      if (error?.name === "AbortError") state.aborted += 1;
      throw error;
    } finally {
      state.inFlight -= 1;
    }
  }

  const credential = {
    getToken: async () => {
      state.tokens += 1;
      return { token: "t", expiresOnTimestamp: Date.now() + 3600000 };
    },
  };

  const httpClient = {
    sendRequest: async (request) => {
      const result = await handle(request.method, request.url, request.body ?? null, request.abortSignal);
      const headers = new request.headers.constructor(result.headers ?? {});
      return { request, status: result.status, headers, bodyAsText: result.body === null ? undefined : JSON.stringify(result.body) };
    },
  };

  const fetchImpl = async (rawUrl, init = {}) => {
    const result = await handle(init.method ?? "GET", String(rawUrl), init.body ?? null, init.signal);
    const headers = result.headers ?? {};
    return {
      status: result.status,
      headers: { get: (name) => headers[name.toLowerCase()] ?? null },
      text: async () => (result.body === null ? "" : JSON.stringify(result.body)),
    };
  };

  function manager(orgs, modules = { ClientManager, createClients }, { passFetch = true } = {}) {
    const clientManager = new modules.ClientManager({
      clientFactory: (config) => modules.createClients(config, { credential, httpClient, ...(passFetch ? { fetchImpl } : {}) }),
    });
    clientManager.initialize(new Map(orgs.map((org) => [org.key, org])));
    return clientManager;
  }

  return { state, credential, httpClient, fetchImpl, manager };
}

export function ownerOrgs() {
  return [
    {
      key: "vbss",
      label: "vbss",
      authMode: "cli",
      subscriptionId: SUB_A,
      subscriptionIds: [SUB_A],
      keyVaults: [VAULT],
      credit: null,
      aiResources: [],
      vms: [],
    },
    {
      key: "sponsor",
      label: "sponsor",
      authMode: "cli",
      subscriptionId: SUB_B,
      subscriptionIds: [SUB_B],
      keyVaults: [],
      credit: { start: "2026-08-01", end: "2026-12-31", initial: 1000, currency: "USD" },
      aiResources: [],
      vms: [],
    },
  ];
}

export function extraOrgs(count) {
  return Array.from({ length: count }, (_, index) => ({
    key: `org${index}`,
    label: `org${index}`,
    authMode: "cli",
    subscriptionId: index % 2 === 0 ? SUB_A : SUB_B,
    subscriptionIds: [index % 2 === 0 ? SUB_A : SUB_B],
    keyVaults: [],
    credit: null,
    aiResources: [],
    vms: [],
  }));
}

export function fastPacing(makePacing = createPacing) {
  const clock = fakeClock();
  return {
    costTag: "project",
    costTagExplicit: false,
    keyVaultExclude: null,
    pacing: makePacing({ now: clock.now, sleep: clock.sleep }),
  };
}
