import { queryWithFallback } from "./cost.js";
import { isFinalRange } from "./cost-gate.js";
import { describeFailure, failureNote } from "./errors.js";
import { addDays, dayKeyOf, dayPoint, daysInMonthOf, diffDays, isRecentDay, makeSeries, monthKeyOf, valueOf } from "./series-util.js";

function segmentsOf(startKey, untilKey) {
  const segments = [];
  let month = startKey.slice(0, 7);
  while (`${month}-01` <= untilKey) {
    const monthStart = `${month}-01`;
    const monthEnd = `${month}-${String(daysInMonthOf(monthStart)).padStart(2, "0")}`;
    segments.push({
      month,
      monthStart,
      monthEnd,
      from: monthStart < startKey ? startKey : monthStart,
      to: monthEnd > untilKey ? untilKey : monthEnd,
    });
    month = addDays(monthEnd, 1).slice(0, 7);
  }
  return segments;
}

function sumRows(rows) {
  let total = 0;
  let counted = 0;
  let currency = null;
  for (const row of rows) {
    const picked = valueOf(row);
    if (!picked) continue;
    total += picked.value;
    counted += 1;
    if (currency === null && picked.unit !== "unknown") currency = picked.unit;
  }
  return counted === 0 ? null : { value: total, currency };
}

export function recordMainTotals(ctx, scope, rows, truncated) {
  if (truncated) return;
  const byMonth = new Map();
  for (const row of rows) {
    const month = monthKeyOf(row);
    if (month) byMonth.set(month, [...(byMonth.get(month) ?? []), row]);
  }
  for (const segment of segmentsOf(dayKeyOf(ctx.fromDate), dayKeyOf(ctx.toDate))) {
    const covered = segment.from === segment.monthStart && (segment.to === segment.monthEnd || segment.to >= ctx.todayKey);
    const total = sumRows(byMonth.get(segment.month) ?? []);
    if (covered && total !== null) store(ctx, `${scope}|${segment.month}`, segment, total);
  }
}

function store(ctx, key, segment, total) {
  if (isFinalRange(segment.to, ctx.todayKey)) ctx.pacing.finalTotals.set(key, { ...total, day: ctx.todayKey });
  else ctx.monthLocal.set(key, total);
}

function lookup(ctx, key) {
  const final = ctx.pacing.finalTotals.get(key);
  return ctx.monthLocal.get(key) ?? (final?.day === ctx.todayKey ? final : null);
}

function runsOf(segments) {
  const runs = [];
  for (const segment of segments) {
    const last = runs[runs.length - 1];
    if (last && addDays(last[last.length - 1].monthEnd, 1) === segment.monthStart) last.push(segment);
    else runs.push([segment]);
  }
  return runs;
}

async function queryRange(ctx, scope, fromKey, toKey, granularity) {
  return queryWithFallback(
    ctx.clients.costManagement,
    scope,
    {
      costType: "ActualCost",
      granularity,
      groupBy: [],
      fromDate: new Date(`${fromKey}T00:00:00Z`),
      toDate: new Date(`${toKey}T23:59:59Z`),
    },
    { gate: ctx.gate, richSupport: ctx.pacing.richSupport }
  );
}

async function consumedSince(ctx, startKey, untilKey) {
  const scope = `subscriptions/${ctx.subscriptionId}`;
  const totals = [];
  const missingFull = [];
  const missingPartial = [];
  for (const segment of segmentsOf(startKey, untilKey)) {
    const full = segment.from === segment.monthStart && (segment.to === segment.monthEnd || segment.to >= ctx.todayKey);
    const key = full ? `${scope}|${segment.month}` : `${scope}|${segment.from}|${segment.to}`;
    const cached = lookup(ctx, key);
    if (cached) totals.push(cached);
    else (full ? missingFull : missingPartial).push({ ...segment, key });
  }
  for (const run of runsOf(missingFull)) {
    const result = await queryRange(ctx, scope, run[0].monthStart, run[run.length - 1].to, "Monthly");
    for (const segment of run) {
      const total = sumRows(result.rows.filter((row) => monthKeyOf(row) === segment.month));
      if (total === null) continue;
      store(ctx, segment.key, segment, total);
      totals.push(total);
    }
  }
  for (const segment of missingPartial) {
    const total = sumRows((await queryRange(ctx, scope, segment.from, segment.to, "None")).rows);
    if (total === null) continue;
    store(ctx, segment.key, segment, total);
    totals.push(total);
  }
  if (totals.length === 0) return null;
  return {
    value: totals.reduce((sum, total) => sum + total.value, 0),
    currency: totals.find((total) => total.currency !== null)?.currency ?? null,
  };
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
    notes.push(failureNote(ctx.label, "credit consumed estimate", describeFailure(error, "cost", { resource: "cost management" })));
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
