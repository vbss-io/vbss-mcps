import { createAggregator, projectFor } from "./ledger.js";
import { createResolver, fetchBalanceTransactions, fetchInvoices, fetchSubscriptions } from "./stripe.js";
import { monthlyMinorOf, normalizeCurrency, toMajor } from "./money.js";
import { addDays, dayStartSeconds, UNATTRIBUTED } from "./util.js";

export function rangeSeconds(range, timeZone) {
  return {
    fromSeconds: dayStartSeconds(range.from, timeZone),
    untilSeconds: dayStartSeconds(addDays(range.to, 1), timeZone),
  };
}

export async function collectRevenue(client, config, range, groupBy) {
  const { fromSeconds, untilSeconds } = rangeSeconds(range, config.timeZone);
  const resolver = createResolver(client);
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
  const recurring = item?.price?.recurring ?? item?.plan ?? null;
  if (!recurring?.interval) return null;
  return { interval: recurring.interval, intervalCount: recurring.interval_count > 0 ? recurring.interval_count : 1 };
}

export async function collectSubscriptions(client, config) {
  const resolver = createResolver(client);
  const result = await fetchSubscriptions(client, { maxPages: config.maxPages });
  const subscriptions = [];
  let skippedItems = 0;
  for (const subscription of result.items) {
    const items = Array.isArray(subscription.items?.data) ? subscription.items.data : [];
    const currency = normalizeCurrency(subscription.currency ?? items[0]?.price?.currency ?? items[0]?.plan?.currency);
    const monthlyMinor = items.reduce((sum, item) => {
      const value = monthlyMinorOf(item);
      if (value === null) {
        skippedItems += 1;
        return sum;
      }
      return sum + value;
    }, 0);
    subscriptions.push({
      status: subscription.status ?? "unknown",
      createdSeconds: subscription.created ?? null,
      endedSeconds: subscription.ended_at ?? subscription.canceled_at ?? null,
      currency,
      app: await resolver.appOfSubscription(subscription),
      monthlyMinor,
      intervals: items.map(intervalOf).filter((value) => value !== null),
    });
  }
  return { subscriptions, truncated: result.truncated, skippedItems, warnings: resolver.warnings() };
}

export async function collectFailedPayments(client, config, range) {
  const { fromSeconds, untilSeconds } = rangeSeconds(range, config.timeZone);
  const resolver = createResolver(client);
  const result = await fetchInvoices(client, { fromSeconds, untilSeconds, maxPages: config.maxPages });
  const failures = [];
  for (const invoice of result.items) {
    const failed = (invoice.attempt_count ?? 0) >= 1 && (invoice.status === "open" || invoice.status === "uncollectible");
    if (!failed) continue;
    failures.push({
      createdSeconds: invoice.created,
      currency: normalizeCurrency(invoice.currency),
      app: await resolver.appOfInvoice(invoice),
    });
  }
  const oldest = result.items.length > 0 ? result.items[result.items.length - 1].created : null;
  return { failures, truncated: result.truncated, oldestCreatedSeconds: oldest, warnings: resolver.warnings() };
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
    const group = bump(apps, app, () => ({ app, project: projectFor(config, account, item.app), total: 0, byStatus: {} }));
    group.total += 1;
    group.byStatus[item.status] = (group.byStatus[item.status] ?? 0) + 1;
    const seen = new Set();
    for (const { interval, intervalCount } of item.intervals) {
      const key = `${interval}|${intervalCount}`;
      if (seen.has(key)) continue;
      seen.add(key);
      bump(intervals, key, () => ({ interval, intervalCount, subscriptions: 0 })).subscriptions += 1;
    }
    if (item.status === "active" || item.status === "trialing") {
      const entry = bump(mrr, `${item.currency}|${app}`, () => ({
        currency: item.currency,
        app,
        project: projectFor(config, account, item.app),
        minor: 0,
        subscriptions: 0,
      }));
      entry.minor += item.monthlyMinor;
      entry.subscriptions += 1;
    }
  }
  const mrrRows = [...mrr.values()]
    .map(({ minor, ...rest }) => ({ ...rest, mrr: toMajor(minor, rest.currency) }))
    .sort((a, b) => `${a.currency}|${a.app}`.localeCompare(`${b.currency}|${b.app}`));
  const totals = new Map();
  for (const entry of mrr.values()) bump(totals, entry.currency, () => ({ currency: entry.currency, minor: 0 })).minor += entry.minor;
  return {
    account: account.key,
    label: account.label,
    total: data.subscriptions.length,
    byStatus,
    byApp: [...apps.values()].sort((a, b) => a.app.localeCompare(b.app)),
    byInterval: [...intervals.values()].sort((a, b) => `${a.interval}|${a.intervalCount}`.localeCompare(`${b.interval}|${b.intervalCount}`)),
    mrr: mrrRows,
    mrrByCurrency: [...totals.values()]
      .map(({ currency, minor }) => ({ currency, mrr: toMajor(minor, currency) }))
      .sort((a, b) => a.currency.localeCompare(b.currency)),
    truncated: data.truncated,
    notes: [
      ...(data.skippedItems > 0 ? [`${data.skippedItems} subscription items without a flat recurring unit amount (tiered, metered or custom) were left out of mrr`] : []),
      ...(data.truncated ? ["subscription list truncated, totals are partial"] : []),
      ...data.warnings,
    ],
  };
}
