import { describeFailure, failureNote } from "./errors.js";
import { safeLabel, safeName, safeRegion } from "./safe.js";
import { currentWindow, dayPoint, makeSeries } from "./series-util.js";
import { resolveResources } from "./resources.js";

export const WARN_PERCENT = 80;

const PROVIDERS = {
  compute: { namespace: "Microsoft.Compute", apiVersion: "2025-04-01", kind: "vm" },
  cognitiveservices: { namespace: "Microsoft.CognitiveServices", apiVersion: "2024-10-01", kind: "ai" },
};

function round(value) {
  return Math.round(value * 100) / 100;
}

export function toQuota(provider, region, item) {
  const used = typeof item.currentValue === "number" ? item.currentValue : null;
  const limit = typeof item.limit === "number" ? item.limit : null;
  const rawName = item.name?.value ?? item.name?.localizedValue ?? null;
  if (rawName === null) return null;
  const name = item.name?.value === undefined ? safeLabel(rawName) : safeName(rawName);
  return {
    provider,
    region,
    quota: name,
    used,
    limit,
    percent: used !== null && limit !== null && limit > 0 ? round((used / limit) * 100) : null,
  };
}

async function locationsFor(ctx, kind) {
  const { resources } = await resolveResources(ctx, kind);
  return [...new Set(resources.map((resource) => resource.location).filter(Boolean))];
}

export async function fetchQuotas(ctx, { provider = "all", location } = {}) {
  const quotas = [];
  const notes = [];
  const selected = provider === "all" ? Object.keys(PROVIDERS) : [provider];
  for (const name of selected) {
    const spec = PROVIDERS[name];
    let regions;
    try {
      regions = location ? [safeRegion(location.toLowerCase())].filter(Boolean) : await locationsFor(ctx, spec.kind);
    } catch (error) {
      notes.push(failureNote(ctx.label, `${name} quota locations`, describeFailure(error, "resourceGraph", { resource: "resource graph" })));
      continue;
    }
    for (const region of regions) {
      const url = `https://management.azure.com/subscriptions/${ctx.subscriptionId}/providers/${spec.namespace}/locations/${region}/usages?api-version=${spec.apiVersion}`;
      try {
        const response = await ctx.memo(`quota|${name}|${region}`, () =>
          ctx.clients.rest.get(url, { resource: `${name} usages` })
        );
        for (const item of response.body?.value ?? []) {
          const quota = toQuota(name, region, item);
          if (quota) quotas.push(quota);
        }
      } catch (error) {
        notes.push(failureNote(ctx.label, `${name} quotas in ${region}`, describeFailure(error, "quotas", { resource: `${name} usages` })));
      }
    }
  }
  return { quotas, notes };
}

export async function collectQuotas(ctx) {
  if (!ctx.clients.rest) return { series: [], notes: [] };
  if (!currentWindow(ctx.fromDate, ctx.toDate, ctx.now).includesToday) return { series: [], notes: [] };
  const { quotas, notes } = await fetchQuotas(ctx);
  const series = [];
  for (const quota of quotas) {
    if (quota.percent === null || !quota.used) continue;
    series.push(
      makeSeries(
        "quota_used_percent",
        "percent",
        { organization: ctx.org, subscriptionId: ctx.subscriptionId, provider: quota.provider, region: quota.region, quota: quota.quota },
        [dayPoint(ctx.todayKey, quota.percent, "complete")]
      )
    );
    if (quota.percent >= WARN_PERCENT) {
      notes.push(`${ctx.label}: quota ${quota.provider}/${quota.region}/${quota.quota} at ${quota.percent}% of the limit`);
    }
  }
  return { series, notes };
}
