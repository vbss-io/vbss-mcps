import { queryWithFallback } from "./cost.js";
import { describeFailure, failureNote } from "./errors.js";
import { dayKeyOf, dayPoint, diffDays, isRecentDay, makeSeries, valueOf } from "./series-util.js";

async function consumedSince(ctx, startKey, untilKey) {
  const scope = `subscriptions/${ctx.subscriptionId}`;
  const fromDate = new Date(`${startKey}T00:00:00Z`);
  const toDate = new Date(`${untilKey}T23:59:59Z`);
  const result = await ctx.memo(`credit|${scope}|${startKey}|${untilKey}`, () =>
    queryWithFallback(ctx.clients.costManagement, scope, {
      costType: "ActualCost",
      granularity: "None",
      groupBy: [],
      fromDate,
      toDate,
    })
  );
  let total = 0;
  let counted = 0;
  let unit = null;
  for (const row of result.rows) {
    const picked = valueOf(row);
    if (!picked) continue;
    total += picked.value;
    counted += 1;
    if (unit === null && picked.unit !== "unknown") unit = picked.unit;
  }
  if (counted === 0) return null;
  return { value: total, currency: result.currency ?? unit };
}

export async function computeCredit(ctx, asOfKey) {
  const credit = ctx.config.credit;
  const notes = [];
  const result = {
    asOf: asOfKey,
    daysRemaining: null,
    consumed: null,
    remaining: null,
    currency: credit.currency,
    consumedPartial: isRecentDay(asOfKey, ctx.todayKey),
    notes,
  };
  if (credit.end !== null) result.daysRemaining = Math.max(0, diffDays(asOfKey, credit.end));
  if (credit.start === null || !ctx.clients.costManagement) return result;
  if (asOfKey < credit.start) return result;
  const untilKey = credit.end !== null && credit.end < asOfKey ? credit.end : asOfKey;
  let consumed = null;
  try {
    consumed = await consumedSince(ctx, credit.start, untilKey);
  } catch (error) {
    notes.push(failureNote(ctx.label, "credit consumed estimate", describeFailure(error, "cost", { resource: "cost management", service: "cost management" })));
  }
  if (consumed === null) return result;
  result.consumed = consumed.value;
  const costCurrency = consumed.currency ?? null;
  if (credit.initial === null) {
    result.currency = costCurrency ?? credit.currency;
    return result;
  }
  if (credit.currency !== null && costCurrency !== credit.currency) {
    notes.push(
      `${ctx.label}: credit currency ${credit.currency} does not match the cost currency ${costCurrency ?? "unknown"}, remaining credit left unknown`
    );
    result.currency = costCurrency ?? credit.currency;
    return result;
  }
  if (credit.currency === null) {
    notes.push(`${ctx.label}: credit initial amount assumed to be in the cost currency ${costCurrency ?? "unknown"}`);
  }
  result.currency = costCurrency ?? credit.currency;
  result.remaining = Math.max(0, credit.initial - consumed.value);
  return result;
}

export async function collectCredit(ctx) {
  const credit = ctx.config.credit;
  if (!credit || !ctx.isPrimary) return { series: [], notes: [] };
  const toKey = dayKeyOf(ctx.toDate);
  const asOfKey = toKey < ctx.todayKey ? toKey : ctx.todayKey;
  if (asOfKey < dayKeyOf(ctx.fromDate)) return { series: [], notes: [] };
  const computed = await computeCredit(ctx, asOfKey);
  const dimensions = { organization: ctx.org, subscriptionId: ctx.subscriptionId };
  const series = [];
  if (credit.end !== null) {
    series.push(makeSeries("credit_days_remaining", "days", dimensions, [dayPoint(asOfKey, computed.daysRemaining, "complete")]));
  }
  if (credit.start !== null) {
    const completeness = computed.consumedPartial ? "partial" : "complete";
    const unit = computed.currency ?? "unknown";
    series.push(makeSeries("credit_consumed_estimate", unit, dimensions, [dayPoint(asOfKey, computed.consumed, completeness)]));
    if (credit.initial !== null) {
      series.push(makeSeries("credit_remaining_estimate", unit, dimensions, [dayPoint(asOfKey, computed.remaining, completeness)]));
    }
  }
  return { series, notes: computed.notes };
}
