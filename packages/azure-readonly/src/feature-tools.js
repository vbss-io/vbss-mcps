import { z } from "zod";
import { fetchAdvisor, fetchResourceHealth } from "./advisor.js";
import { collectAiUsage } from "./ai.js";
import { parseRange } from "./cost.js";
import { computeCredit } from "./credit.js";
import { describeFailure } from "./errors.js";
import { InputError } from "./errors.js";
import { createBudget } from "./cost-gate.js";
import { buildContext, gateFor, pacingOf } from "./features.js";
import { computeMonthEndForecast } from "./forecast.js";
import { expiringWithin, listSecretMetadata } from "./keyvault.js";
import { fetchQuotas } from "./quotas.js";
import { createMemo } from "./series-util.js";
import { failureResult, truncatedResult } from "./util.js";
import { collectVmMetrics } from "./vm.js";

const MAX_TITLES = 50;

async function contextFor(clientManager, now, settings, { organization, subscriptionId, from, to, only }) {
  const declared = clientManager.getSubscriptionIds(organization);
  const target = subscriptionId ?? declared[0];
  if (!declared.includes(target)) {
    throw new InputError(`Subscription "${target}" is not declared for organization "${organization}". Declared: ${declared.join(", ")}`);
  }
  const current = now();
  const range = from && to ? parseRange(from, to) : { fromDate: current, toDate: current };
  const pacing = pacingOf(settings);
  const budget = createBudget(pacing);
  const ctx = buildContext(clientManager, {
    pacing,
    budget,
    gate: await gateFor(clientManager, organization, target, pacing, budget),
    org: organization,
    subscriptionId: target,
    fromDate: range.fromDate,
    toDate: range.toDate,
    now: current,
    settings,
    memo: createMemo(),
  });
  ctx.only = only ?? null;
  return ctx;
}

export function registerFeatureTools(server, clientManager, { now, settings }) {
  const organization = z.string().describe("Organization identifier (use list_organizations to see available ones)");
  const subscriptionId = z.string().optional().describe("Subscription id declared for the organization (default: the main subscription)");
  const wrap = (feature, handler) => async (args) => {
    try {
      return truncatedResult(await handler(args));
    } catch (error) {
      return failureResult(error, feature);
    }
  };
  const open = (args) => contextFor(clientManager, now, settings, args);

  server.tool(
    "get_credit_status",
    "Estimated Azure credit status from configuration (AZURE_<ORG>_CREDIT_START, _CREDIT_END, _CREDIT_INITIAL, _CREDIT_CURRENCY): exact days remaining, estimated consumption (ActualCost since the start date, lags up to 72h) and estimated remaining credit, null when the initial amount is missing or the currency does not match. No Azure API exposes the Sponsorship balance.",
    { organization },
    wrap("cost", async (args) => {
      const ctx = await open({ organization: args.organization });
      if (!ctx.config.credit) {
        return {
          organization: args.organization,
          configured: false,
          hint: `Set AZURE_${args.organization.toUpperCase()}_CREDIT_END (and optionally _CREDIT_START, _CREDIT_INITIAL, _CREDIT_CURRENCY)`,
        };
      }
      const computed = await computeCredit(ctx, ctx.todayKey);
      return { organization: args.organization, subscriptionId: ctx.subscriptionId, configured: true, ...computed };
    })
  );

  server.tool(
    "list_expiring_secrets",
    "Key Vault secret metadata only (name, enabled, expiry date, days to expiry), never values. Vaults come from AZURE_<ORG>_KEYVAULTS; names matching AZURE_KEYVAULT_EXCLUDE are skipped. Needs the Key Vault Reader role (or the list policy) on each vault.",
    {
      organization,
      vault: z.string().optional().describe("One of the configured vaults (default: all configured vaults)"),
      withinDays: z.number().int().min(0).max(3650).default(30).describe("Return enabled secrets expiring within this many days, including already expired ones"),
    },
    wrap("keyvault", async (args) => {
      const ctx = await open({ organization: args.organization });
      const configured = ctx.config.keyVaults ?? [];
      if (configured.length === 0) {
        return { organization: args.organization, configured: false, hint: `Set AZURE_${args.organization.toUpperCase()}_KEYVAULTS` };
      }
      if (args.vault && !configured.includes(args.vault)) {
        throw new InputError(`Vault "${args.vault}" is not configured for organization "${args.organization}". Configured: ${configured.join(", ")}`);
      }
      const vaults = [];
      for (const vault of args.vault ? [args.vault] : configured) {
        try {
          const { secrets, truncated } = await listSecretMetadata(ctx, vault);
          const expiring = expiringWithin(secrets, args.withinDays).sort((a, b) => a.daysToExpiry - b.daysToExpiry);
          vaults.push({
            vault,
            secretCount: secrets.length,
            withoutExpiry: secrets.filter((secret) => secret.expiresAt === null).length,
            truncated,
            expiring,
          });
        } catch (error) {
          const failure = describeFailure(error, "keyvault");
          vaults.push({ vault, error: failure.errorClass, ...(failure.role ? { missingRole: failure.role } : {}) });
        }
      }
      return { organization: args.organization, withinDays: args.withinDays, vaults };
    })
  );

  server.tool(
    "get_cost_forecast",
    "Month-end cost forecast from Cost Management (actual plus forecast); when the offer does not support it, falls back to a linear run-rate over the days with data and says so in method.",
    { organization, subscriptionId },
    wrap("cost", async (args) => {
      const ctx = await open(args);
      const forecast = await computeMonthEndForecast(ctx);
      return {
        organization: args.organization,
        subscriptionId: ctx.subscriptionId,
        ...forecast,
        completeness: forecast.value === null ? "unknown" : "partial",
      };
    })
  );

  const period = {
    from: z.string().describe("Start date (ISO, e.g., 2026-11-01); metrics keep at most the last 31 days"),
    to: z.string().describe("End date (ISO, e.g., 2026-11-20)"),
  };

  server.tool(
    "get_ai_usage",
    "Daily Azure OpenAI / AI Foundry usage per deployment: prompt, completion and total tokens, requests and HTTP 429 count. Accounts come from AZURE_<ORG>_AI_RESOURCES or are discovered by type. Needs Monitoring Reader.",
    { organization, subscriptionId, ...period, account: z.string().optional().describe("Only this account name") },
    wrap("metrics", async (args) => {
      const ctx = await open({ ...args, only: args.account });
      const { series, notes } = await collectAiUsage(ctx);
      return { organization: args.organization, subscriptionId: ctx.subscriptionId, series, notes };
    })
  );

  server.tool(
    "get_vm_metrics",
    "Daily average and maximum VM metrics: CPU percent, available memory, disk and network bytes, CPU credits when the size exposes them. VMs come from AZURE_<ORG>_VMS or are discovered. Needs Monitoring Reader.",
    { organization, subscriptionId, ...period, vm: z.string().optional().describe("Only this VM name") },
    wrap("metrics", async (args) => {
      const ctx = await open({ ...args, only: args.vm });
      const { series, notes } = await collectVmMetrics(ctx);
      return { organization: args.organization, subscriptionId: ctx.subscriptionId, series, notes };
    })
  );

  server.tool(
    "get_advisor_recommendations",
    "Azure Advisor recommendation counts by category (Resource Graph advisorresources) plus the top items as allowlisted fields only (category, impact, recommendationTypeId, impacted resource type and name, no free-text titles). Needs Reader.",
    { organization, subscriptionId, category: z.string().optional().describe("Only items of this category") },
    wrap("resourceGraph", async (args) => {
      const ctx = await open(args);
      const { counts, items, truncated } = await fetchAdvisor(ctx);
      const wanted = args.category?.toLowerCase();
      const recommendations = items.filter((item) => !wanted || item.category.toLowerCase() === wanted).slice(0, MAX_TITLES);
      return { organization: args.organization, subscriptionId: ctx.subscriptionId, counts: Object.fromEntries(counts), truncated, recommendations };
    })
  );

  server.tool(
    "get_resource_health",
    "Resource Health availability counts by state (Resource Graph healthresources) plus the resources that are not Available. Needs Reader.",
    { organization, subscriptionId },
    wrap("resourceGraph", async (args) => {
      const ctx = await open(args);
      const { counts, affected, truncated } = await fetchResourceHealth(ctx);
      return {
        organization: args.organization,
        subscriptionId: ctx.subscriptionId,
        counts: Object.fromEntries(counts),
        truncated,
        affected: affected.slice(0, MAX_TITLES),
      };
    })
  );

  server.tool(
    "get_quotas",
    "Quota usage percent per quota name and region for Compute (vCPU families) and Cognitive Services (AI), for the regions of the VMs and AI accounts of the subscription. Needs Reader.",
    {
      organization,
      subscriptionId,
      provider: z.enum(["all", "compute", "cognitiveservices"]).default("all").describe("Quota provider"),
      location: z.string().optional().describe("Azure region (e.g., brazilsouth); default: regions of the discovered resources"),
      minPercent: z.number().min(0).max(100).default(0).describe("Only quotas at or above this percent used"),
    },
    wrap("quotas", async (args) => {
      const ctx = await open(args);
      const { quotas, notes } = await fetchQuotas(ctx, { provider: args.provider, location: args.location });
      const filtered = quotas
        .filter((quota) => quota.percent !== null && quota.percent >= args.minPercent && (quota.used ?? 0) > 0)
        .sort((a, b) => b.percent - a.percent);
      return { organization: args.organization, subscriptionId: ctx.subscriptionId, quotas: filtered, notes };
    })
  );
}
