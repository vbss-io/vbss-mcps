import { createBudget, createGate, createPacing } from "./cost-gate.js";
import { collectAdvisor, collectResourceHealth } from "./advisor.js";
import { collectAiUsage } from "./ai.js";
import { collectCredit } from "./credit.js";
import { describeFailure, failureNote } from "./errors.js";
import { collectForecast, FORECAST_API_VERSION } from "./forecast.js";
import { collectSecrets, KEYVAULT_API_VERSION } from "./keyvault.js";
import { listMetricNames } from "./metrics.js";
import { collectQuotas } from "./quotas.js";
import { resolveResources } from "./resources.js";
import { createMemo, dayKeyOf } from "./series-util.js";
import { collectCostByTag } from "./tags.js";
import { collectVmMetrics } from "./vm.js";

const COLLECTORS = [
  ["cost by tag", collectCostByTag],
  ["cost forecast", collectForecast],
  ["credit", collectCredit],
  ["ai usage", collectAiUsage],
  ["vm metrics", collectVmMetrics],
  ["advisor", collectAdvisor],
  ["resource health", collectResourceHealth],
  ["quotas", collectQuotas],
  ["secrets", collectSecrets],
];

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function tenantKeyOf(config) {
  return config.tenantId ? config.tenantId.toLowerCase() : `org:${config.key}`;
}

function guidOrNull(value) {
  return typeof value === "string" && GUID.test(value) ? value.toLowerCase() : null;
}

function tenantOfToken(token) {
  try {
    return guidOrNull(JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8")).tid);
  } catch {
    return null;
  }
}

export async function resolveTenantKey(clientManager, org, subscriptionId, pacing, knownSubscription = null) {
  const config = clientManager.getConfig(org);
  if (config.tenantId) return tenantKeyOf(config);
  if (pacing.tenants.has(org)) return pacing.tenants.get(org);
  const clients = clientManager.getClients(org);
  let key = null;
  try {
    key = tenantOfToken((await clients.credential?.getToken?.("https://management.azure.com/.default"))?.token);
  } catch {
    key = null;
  }
  if (key === null && knownSubscription) key = guidOrNull(knownSubscription.tenantId);
  if (key === null && !knownSubscription) {
    try {
      key = guidOrNull((await clients.subscriptions.subscriptions.get(subscriptionId)).tenantId);
    } catch {
      key = null;
    }
  }
  const resolved = key ?? tenantKeyOf(config);
  pacing.tenants.set(org, resolved);
  return resolved;
}

export async function gateFor(clientManager, org, subscriptionId, pacing, budget, knownSubscription = null) {
  const tenantKey = await resolveTenantKey(clientManager, org, subscriptionId, pacing, knownSubscription);
  return createGate(pacing, tenantKey, budget);
}

export function pacingOf(settings) {
  return settings?.pacing ?? createPacing();
}

function pacedRest(rest, budget) {
  if (!rest) return rest;
  const withSleep = (options) => ({ ...options, sleep: budget.sleep });
  return {
    get: (url, options) => rest.get(url, withSleep(options)),
    post: (url, body, options) => rest.post(url, body, withSleep(options)),
    getPaged: (url, options) => rest.getPaged(url, withSleep(options)),
  };
}

export function buildContext(clientManager, { org, subscriptionId, fromDate, toDate, now, settings, memo = createMemo(), pacing = pacingOf(settings), budget = createBudget(pacing), gate, monthLocal = new Map() }) {
  const config = clientManager.getConfig(org);
  const clients = clientManager.getClients(org);
  return {
    org,
    config,
    pacing,
    gate: gate ?? createGate(pacing, tenantKeyOf(config), budget),
    monthLocal,
    clients: { ...clients, rest: pacedRest(clients.rest, budget) },
    subscriptionId,
    isPrimary: subscriptionId === config.subscriptionId,
    label: `${org}/${subscriptionId}`,
    fromDate,
    toDate,
    now,
    todayKey: dayKeyOf(now),
    settings,
    memo,
  };
}

export async function runCollectors(ctx) {
  const series = [];
  const notes = [];
  for (const [name, collector] of COLLECTORS) {
    try {
      const result = await collector(ctx);
      series.push(...result.series);
      notes.push(...result.notes);
    } catch (error) {
      notes.push(failureNote(ctx.label, name, describeFailure(error, "resourceGraph", { resource: name })));
    }
  }
  return { series, notes };
}

class BlamedError extends Error {
  constructor(feature, cause) {
    super("blamed");
    this.feature = feature;
    this.cause = cause;
  }
}

async function discovering(run) {
  try {
    return await run();
  } catch (error) {
    throw new BlamedError("resourceGraph", error);
  }
}

async function probe(facts, prefix, name, feature, run) {
  const key = `${prefix}.feature.${name}`;
  try {
    facts[key] = await run();
  } catch (error) {
    const failure = error instanceof BlamedError ? describeFailure(error.cause, error.feature) : describeFailure(error, feature);
    facts[key] = `unavailable: ${failure.errorClass}`;
    if (failure.role) facts[`${key}.role`] = failure.role;
  }
}

async function firstResource(ctx) {
  for (const kind of ["vm", "ai"]) {
    const { resources } = await discovering(() => resolveResources(ctx, kind));
    if (resources.length > 0) return resources[0];
  }
  return null;
}

async function firstLocation(ctx) {
  for (const kind of ["vm", "ai"]) {
    const { resources } = await discovering(() => resolveResources(ctx, kind));
    const located = resources.find((resource) => resource.location);
    if (located) return { kind, location: located.location };
  }
  return null;
}

export async function probeFeatures(ctx) {
  const facts = {};
  const prefix = ctx.label.replace("/", ".");
  const { rest, resourceGraph, monitor } = ctx.clients;
  const off = (reason) => `off: ${reason}`;

  await probe(facts, prefix, "forecast", "cost", async () => {
    if (!rest) return off("rest client unavailable");
    const month = ctx.todayKey.slice(0, 7);
    const url = `https://management.azure.com/subscriptions/${ctx.subscriptionId}/providers/Microsoft.CostManagement/forecast?api-version=${FORECAST_API_VERSION}`;
    const response = await ctx.gate.run(1, () => rest.post(
      url,
      {
        type: "ActualCost",
        timeframe: "Custom",
        timePeriod: { from: `${month}-01T00:00:00Z`, to: `${ctx.todayKey}T23:59:59Z` },
        dataset: { granularity: "Monthly", aggregation: { totalCost: { name: "PreTaxCost", function: "Sum" } } },
      },
      { resource: "cost forecast", maxRetries: 0 }
    ));
    return response.body === null ? "unavailable: no forecast data" : "available";
  });

  await probe(facts, prefix, "metrics", "metrics", async () => {
    if (!monitor) return off("monitor client unavailable");
    const resource = await firstResource(ctx);
    if (!resource) return off("no vm or ai resources found");
    await listMetricNames(monitor, resource.id, ctx.gate);
    return "available";
  });

  const graphProbe = (query) => async () => {
    if (!resourceGraph) return off("resource graph client unavailable");
    await ctx.gate.retry(() => resourceGraph.resources({ subscriptions: [ctx.subscriptionId], query: `${query} | take 1`, options: { top: 1 } }));
    return "available";
  };
  await probe(facts, prefix, "advisor", "resourceGraph", graphProbe("advisorresources"));
  await probe(facts, prefix, "resourceHealth", "resourceGraph", graphProbe("healthresources"));

  await probe(facts, prefix, "quotas", "quotas", async () => {
    if (!rest) return off("rest client unavailable");
    const found = await firstLocation(ctx);
    if (!found) return off("no located vm or ai resources found");
    const namespace = found.kind === "vm" ? "Microsoft.Compute" : "Microsoft.CognitiveServices";
    const apiVersion = found.kind === "vm" ? "2025-04-01" : "2024-10-01";
    await rest.get(
      `https://management.azure.com/subscriptions/${ctx.subscriptionId}/providers/${namespace}/locations/${found.location}/usages?api-version=${apiVersion}`,
      { resource: "usages" }
    );
    return "available";
  });

  if (ctx.isPrimary) {
    const vaults = ctx.config.keyVaults ?? [];
    if (vaults.length === 0) {
      facts[`${prefix}.feature.keyvault`] = off(`AZURE_${ctx.org.toUpperCase()}_KEYVAULTS not set`);
    }
    for (const vault of vaults) {
      await probe(facts, prefix, `keyvault.${vault}`, "keyvault", async () => {
        if (!rest) return off("rest client unavailable");
        await rest.get(`https://${vault}.vault.azure.net/secrets?api-version=${KEYVAULT_API_VERSION}&maxresults=1`, {
          resource: "keyvault"
        });
        return "available";
      });
    }
  }
  return facts;
}
