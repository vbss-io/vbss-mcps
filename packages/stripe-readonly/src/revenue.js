import { unexpectedResponse } from "./client.js";
import { createAggregator, projectFor } from "./ledger.js";
import { createResolver, fetchBalanceTransactions, fetchInvoices, fetchSubscriptions } from "./stripe.js";
import { isSafeMinor, monthlyMinorOf, toMajor } from "./money.js";
import { addDays, dayStartSeconds, redact, UNATTRIBUTED } from "./util.js";

const SUBSCRIPTION_RESOURCE = "subscriptions";

export function rangeSeconds(range, timeZone) {
  return {
    fromSeconds: dayStartSeconds(range.from, timeZone),
    untilSeconds: dayStartSeconds(addDays(range.to, 1), timeZone),
  };
}

export async function collectRevenue(client, config, range, groupBy) {
  const { fromSeconds, untilSeconds } = rangeSeconds(range, config.timeZone);
  const resolver = createResolver(client, { appProjects: config.appProjects });
  const aggregator = createAggregator({ timeZone: config.timeZone, groupBy });
  const result = await fetchBalanceTransactions(client, { fromSeconds, untilSeconds, maxPages: config.maxPages });
  for (const txn of result.items) {
    aggregator.add(txn, await resolver.appOfTransaction(txn));
  }
  const oldest = result.items.length > 0 ? result.items[result.items.length - 1].created : null;
  return {
    rows: aggregator.rows(),
    payouts: aggregator.payouts(),
    ignored: aggregator.ignored(),
    truncated: result.truncated,
    oldestCreatedSeconds: oldest,
    transactionCount: result.items.length,
    warnings: resolver.warnings(),
  };
}

function intervalOf(item) {
  const recurring = item.price?.recurring ?? item.plan ?? null;
  if (!recurring) return null;
  return { interval: recurring.interval, intervalCount: recurring.interval_count };
}

function currencyOf(subscription) {
  const first = subscription.items.data[0];
  const currency = subscription.currency ?? first?.price?.currency ?? first?.plan?.currency ?? null;
  if (currency === null) throw unexpectedResponse(SUBSCRIPTION_RESOURCE);
  return currency;
}

function monthlyTotal(items) {
  const values = items.map(monthlyMinorOf);
  if (values.some((value) => value === null)) return { monthlyMinor: 0, mrrUnknown: true };
  const total = values.reduce((sum, value) => sum + value, 0);
  return isSafeMinor(total) ? { monthlyMinor: total, mrrUnknown: false } : { monthlyMinor: 0, mrrUnknown: true };
}

export async function collectSubscriptions(client, config) {
  const resolver = createResolver(client, { appProjects: config.appProjects });
  const result = await fetchSubscriptions(client, { maxPages: config.maxPages });
  const subscriptions = [];
  for (const subscription of result.items) {
    const items = subscription.items.data;
    const total = monthlyTotal(items);
    subscriptions.push({
      status: subscription.status,
      createdSeconds: subscription.created,
      endedSeconds: subscription.ended_at ?? subscription.canceled_at ?? null,
      currency: currencyOf(subscription),
      app: await resolver.appOfSubscription(subscription),
      monthlyMinor: total.monthlyMinor,
      mrrUnknown: total.mrrUnknown || subscription.items.has_more === true,
      intervals: items.map(intervalOf).filter((value) => value !== null),
    });
  }
  return { subscriptions, truncated: result.truncated, warnings: resolver.warnings() };
}

export async function collectFailedPayments(client, config, range) {
  const { fromSeconds, untilSeconds } = rangeSeconds(range, config.timeZone);
  const resolver = createResolver(client, { appProjects: config.appProjects });
  const result = await fetchInvoices(client, { fromSeconds, untilSeconds, maxPages: config.maxPages });
  const failures = [];
  let unrecognizedStatus = 0;
  for (const invoice of result.items) {
    if (invoice.status === "other") unrecognizedStatus += 1;
    const failed = invoice.attempt_count >= 1 && (invoice.status === "open" || invoice.status === "uncollectible");
    if (!failed) continue;
    failures.push({ createdSeconds: invoice.created, currency: invoice.currency, app: await resolver.appOfInvoice(invoice) });
  }
  const oldest = result.items.length > 0 ? result.items[result.items.length - 1].created : null;
  return { failures, unrecognizedStatus, truncated: result.truncated, oldestCreatedSeconds: oldest, warnings: resolver.warnings() };
}

function bump(map, key, init) {
  if (!map.has(key)) map.set(key, init());
  return map.get(key);
}

export function summarizeSubscriptions(config, account, data) {
  const byStatus = {};
  const apps = new Map();
  const intervals = new Map();
  const mrr = new Map();
  for (const item of data.subscriptions) {
    const app = item.app ?? UNATTRIBUTED;
    byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
    const group = bump(apps, app, () => ({ app, project: projectFor(config, account, item.app), total: 0, pastDue: 0, byStatus: {} }));
    group.total += 1;
    if (item.status === "past_due") group.pastDue += 1;
    group.byStatus[item.status] = (group.byStatus[item.status] ?? 0) + 1;
    const seen = new Set();
    for (const { interval, intervalCount } of item.intervals) {
      const key = `${interval}|${intervalCount}`;
      if (seen.has(key)) continue;
      seen.add(key);
      bump(intervals, key, () => ({ interval, intervalCount, subscriptions: 0 })).subscriptions += 1;
    }
    if (item.status === "active") {
      const entry = bump(mrr, `${item.currency}|${app}`, () => ({
        currency: item.currency,
        app,
        project: projectFor(config, account, item.app),
        minor: 0,
        subscriptions: 0,
        unknown: 0,
      }));
      entry.subscriptions += 1;
      const next = entry.minor + item.monthlyMinor;
      if (item.mrrUnknown || !isSafeMinor(next)) entry.unknown += 1;
      else entry.minor = next;
    }
  }
  const mrrRows = [...mrr.values()]
    .map(({ minor, unknown, ...rest }) => ({
      ...rest,
      mrr: unknown > 0 ? null : toMajor(minor, rest.currency),
      unknownSubscriptions: unknown,
    }))
    .sort((a, b) => `${a.currency}|${a.app}`.localeCompare(`${b.currency}|${b.app}`));
  const totals = new Map();
  for (const entry of mrr.values()) {
    const total = bump(totals, entry.currency, () => ({ currency: entry.currency, minor: 0, unknown: 0 }));
    const next = total.minor + entry.minor;
    if (isSafeMinor(next)) total.minor = next;
    else total.unknown += 1;
    total.unknown += entry.unknown;
  }
  const unrecognizedStatus = byStatus.other ?? 0;
  const unknownTotal = mrrRows.reduce((sum, row) => sum + row.unknownSubscriptions, 0);
  return {
    account: account.key,
    label: account.label,
    total: data.subscriptions.length,
    pastDue: byStatus.past_due ?? 0,
    byStatus,
    byApp: [...apps.values()].sort((a, b) => a.app.localeCompare(b.app)),
    byInterval: [...intervals.values()].sort((a, b) => `${a.interval}|${a.intervalCount}`.localeCompare(`${b.interval}|${b.intervalCount}`)),
    mrr: mrrRows,
    mrrByCurrency: [...totals.values()]
      .map(({ currency, minor, unknown }) => ({ currency, mrr: unknown > 0 ? null : toMajor(minor, currency) }))
      .sort((a, b) => a.currency.localeCompare(b.currency)),
    truncated: data.truncated,
    notes: [
      ...(unknownTotal > 0 ? [`mrr unknown for ${unknownTotal} active subscription${unknownTotal === 1 ? "" : "s"} with tiered, metered, incomplete or no flat unit amount prices`] : []),
      ...(data.truncated ? ["subscription list truncated, totals are partial"] : []),
      ...(unrecognizedStatus > 0 ? [`${unrecognizedStatus} subscription${unrecognizedStatus === 1 ? "" : "s"} with an unrecognized status are counted as other`] : []),
      ...data.warnings,
    ].map((note) => redact(note)),
  };
}
