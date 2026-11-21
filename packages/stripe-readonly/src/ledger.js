import { unexpectedResponse } from "./client.js";
import { toMajor } from "./money.js";
import { bucketOf, UNATTRIBUTED } from "./util.js";

function plus(total, amount) {
  const result = total + amount;
  if (!Number.isSafeInteger(result)) throw unexpectedResponse("balance_transactions");
  return result;
}

export function deltasOf(txn) {
  const { amount, fee } = txn;
  switch (txn.reporting_category) {
    case "charge":
    case "charge_failure":
      return { gross: amount, fees: fee };
    case "refund":
    case "refund_failure":
      return { refunds: -amount, fees: fee };
    case "dispute":
    case "dispute_reversal":
      return { disputes: -amount, fees: fee };
    case "fee":
      return { fees: fee - amount };
    case "payout":
    case "payout_reversal":
      return { payouts: -amount };
    default:
      return null;
  }
}

export function createAggregator({ timeZone, groupBy }) {
  const rows = new Map();
  const payouts = new Map();
  const ignored = new Map();

  function add(txn, app) {
    const deltas = deltasOf(txn);
    const { currency } = txn;
    if (deltas === null) {
      ignored.set(txn.reporting_category, (ignored.get(txn.reporting_category) ?? 0) + 1);
      return;
    }
    const bucket = bucketOf(txn.created, timeZone, groupBy);
    if (deltas.payouts !== undefined) {
      const key = `${bucket}|${currency}`;
      const entry = payouts.get(key) ?? { bucket, currency, payouts: 0 };
      entry.payouts = plus(entry.payouts, deltas.payouts);
      payouts.set(key, entry);
      return;
    }
    const appKey = app ?? UNATTRIBUTED;
    const key = `${bucket}|${currency}|${appKey}`;
    const entry = rows.get(key) ?? { bucket, currency, app: appKey, gross: 0, refunds: 0, disputes: 0, fees: 0, net: 0 };
    entry.gross = plus(entry.gross, deltas.gross ?? 0);
    entry.refunds = plus(entry.refunds, deltas.refunds ?? 0);
    entry.disputes = plus(entry.disputes, deltas.disputes ?? 0);
    entry.fees = plus(entry.fees, deltas.fees ?? 0);
    entry.net = plus(entry.net, txn.net);
    rows.set(key, entry);
  }

  return {
    add,
    rows: () => [...rows.values()],
    payouts: () => [...payouts.values()],
    ignored: () => Object.fromEntries([...ignored.entries()].sort()),
  };
}

export function majorRow(row) {
  const convert = (value) => toMajor(value, row.currency);
  return {
    period: row.bucket,
    currency: row.currency,
    app: row.app,
    gross: convert(row.gross),
    refunds: convert(row.refunds),
    disputes: convert(row.disputes),
    fees: convert(row.fees),
    net: convert(row.net),
  };
}

export function compareRows(a, b) {
  const keyA = `${a.period ?? a.bucket}|${a.currency}|${a.app ?? ""}`;
  const keyB = `${b.period ?? b.bucket}|${b.currency}|${b.app ?? ""}`;
  if (keyA < keyB) return -1;
  return keyA > keyB ? 1 : 0;
}

export function projectFor(config, account, app) {
  if (app !== null && app !== undefined && Object.hasOwn(config.appProjects, app)) return config.appProjects[app];
  return account.project ?? UNATTRIBUTED;
}

export function ignoredNote(ignored) {
  const entries = Object.entries(ignored);
  if (entries.length === 0) return null;
  const listed = entries.map(([category, count]) => `${category} (${count})`).join(", ");
  return `balance transactions in other categories were not counted as revenue: ${listed}`;
}
