import { queryWithFallback, truncationNote } from "./cost.js";
import { monthsSpanned, SOFT_BUDGET_QPU } from "./cost-gate.js";
import { describeFailure, failureNote } from "./errors.js";
import { safeName } from "./safe.js";
import { makeSeries, monthKeyOf, monthWindows, pointsFor, valueOf } from "./series-util.js";

export const UNTAGGED = "untagged";

export function tagValueOf(row, tag) {
  const raw = typeof row.TagValue === "string" ? row.TagValue.trim() : "";
  const prefix = `${tag.toLowerCase()}$`;
  const value = raw.toLowerCase().startsWith(prefix) ? raw.slice(prefix.length).trim() : raw;
  return value === "" ? UNTAGGED : safeName(value);
}

export async function queryCostByTag(ctx, tag) {
  const scope = `subscriptions/${ctx.subscriptionId}`;
  const key = `tag|${scope}|${tag}|${ctx.fromDate.toISOString()}|${ctx.toDate.toISOString()}`;
  return ctx.memo(key, () =>
    queryWithFallback(
      ctx.clients.costManagement,
      scope,
      {
        costType: "ActualCost",
        granularity: "Monthly",
        groupBy: [{ type: "TagKey", name: tag }],
        fromDate: ctx.fromDate,
        toDate: ctx.toDate,
      },
      { gate: ctx.gate, richSupport: ctx.pacing.richSupport }
    )
  );
}

export function groupByTag(rows, tag) {
  const groups = new Map();
  for (const row of rows) {
    const month = monthKeyOf(row);
    const picked = valueOf(row);
    if (!month || !picked) continue;
    const value = tagValueOf(row, tag);
    if (!groups.has(value)) groups.set(value, { unit: picked.unit, months: new Map() });
    const entry = groups.get(value);
    entry.months.set(month, (entry.months.get(month) ?? 0) + picked.value);
  }
  return groups;
}

export async function collectCostByTag(ctx) {
  const tag = ctx.settings.costTag;
  if (!tag || !ctx.clients.costManagement) return { series: [], notes: [] };
  const notes = [];
  const months = monthsSpanned(ctx.fromDate, ctx.toDate);
  if (!ctx.settings.costTagExplicit && ctx.gate.spent + months > SOFT_BUDGET_QPU) {
    return {
      series: [],
      notes: [`${ctx.label}: cost by tag skipped, the period would exceed the Cost Management budget of ${SOFT_BUDGET_QPU} QPU per snapshot; set AZURE_COST_TAG explicitly to run it anyway`],
    };
  }
  let result;
  try {
    result = await queryCostByTag(ctx, tag);
  } catch (error) {
    const failure = describeFailure(error, "cost", { resource: "cost management" });
    return { series: [], notes: [failureNote(ctx.label, `cost by tag ${tag}`, failure)] };
  }
  const note = truncationNote(result);
  if (note) notes.push(`${ctx.label}: cost by tag ${tag}: ${note}`);
  const windows = monthWindows(ctx.fromDate, ctx.toDate);
  const today = ctx.todayKey;
  const series = [];
  for (const [value, entry] of groupByTag(result.rows, tag)) {
    series.push(
      makeSeries(
        "cost_by_tag",
        entry.unit,
        { organization: ctx.org, subscriptionId: ctx.subscriptionId, tagKey: tag, tagValue: value },
        pointsFor(windows, entry.months, today)
      )
    );
  }
  return { series, notes };
}
