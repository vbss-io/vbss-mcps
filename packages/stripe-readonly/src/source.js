import { createHash } from "node:crypto";
import { isAuthError, isExpiredCredential, isPermissionError } from "./client.js";
import { projectFor } from "./ledger.js";
import { isSafeMinor, toMajor } from "./money.js";
import { collectFailedPayments, collectRevenue, collectSubscriptions } from "./revenue.js";
import { Account, Balance, ProbeList, ProbeTransactions, shapeOf } from "./schemas.js";
import {
  addDays,
  bucketOf,
  dayOf,
  dayStartMs,
  isoOfSeconds,
  isPartialWindow,
  errorClass,
  redact,
  monthWindows,
  parseRange,
  UNATTRIBUTED,
} from "./util.js";

export const CONTRACT_VERSION = 1;

export const PROBES = [
  { resource: "balance", path: "/v1/balance", query: {}, permission: "Balance", schema: Balance },
  { resource: "account", path: "/v1/account", query: {}, permission: "Account", schema: Account },
  { resource: "balance_transactions", path: "/v1/balance_transactions", query: { limit: 1 }, permission: "Balance transaction sources", schema: ProbeTransactions },
  { resource: "charges", path: "/v1/charges", query: { limit: 1 }, permission: "Charges and Refunds", schema: ProbeList },
  { resource: "refunds", path: "/v1/refunds", query: { limit: 1 }, permission: "Charges and Refunds", schema: ProbeList },
  { resource: "disputes", path: "/v1/disputes", query: { limit: 1 }, permission: "Disputes", schema: ProbeList },
  { resource: "payment_intents", path: "/v1/payment_intents", query: { limit: 1 }, permission: "PaymentIntents", schema: ProbeList },
  { resource: "invoices", path: "/v1/invoices", query: { limit: 1 }, permission: "Invoices", schema: ProbeList },
  { resource: "subscriptions", path: "/v1/subscriptions", query: { limit: 1, status: "all" }, permission: "Subscriptions", schema: ProbeList },
  { resource: "customers", path: "/v1/customers", query: { limit: 1 }, permission: "Customers", schema: ProbeList },
  { resource: "payouts", path: "/v1/payouts", query: { limit: 1 }, permission: "Payouts", schema: ProbeList },
];

const MONEY_METRICS = ["gross", "refunds", "disputes", "fees", "net"];
const NEVER_STARTED = new Set(["incomplete", "incomplete_expired"]);
const CREDENTIAL_RANK = { valid: 0, unknown: 1, expiring: 2, expired: 3 };

function isUndetermined(error) {
  return !Number.isFinite(error?.status) || error.status === 429 || error.status >= 500;
}

async function probeAccount(client, account, details, problems) {
  const prefix = `account.${account.key}`;
  details[`${prefix}.key.restricted`] = true;
  details[`${prefix}.key.mode`] = account.mode;
  let credential = "valid";
  let latest = null;
  for (const probe of PROBES) {
    const field = `${prefix}.${probe.resource}`;
    try {
      const result = shapeOf(probe.schema, await client.get(probe.path, probe.query), probe.resource);
      details[`${field}.readable`] = true;
      if (probe.resource === "balance_transactions") latest = result.data[0]?.created ?? null;
    } catch (error) {
      details[`${field}.readable`] = false;
      if (isAuthError(error)) {
        credential = "expired";
        details[`${prefix}.key.error`] = "key rejected";
        problems.push(
          isExpiredCredential(error)
            ? `${account.key}: API key expired`
            : `${account.key}: API key rejected (revoked, rolled or invalid)`
        );
        break;
      }
      if (probe.resource === "balance" && isUndetermined(error)) credential = "unknown";
      const failure = errorClass(error, { permission: probe.permission });
      details[`${field}.error`] = failure;
      problems.push(
        isPermissionError(error)
          ? `${account.key}: ${probe.resource} not readable, missing Read permission "${probe.permission}"`
          : `${account.key}: ${probe.resource} query failed (${failure})`
      );
    }
  }
  details[`${prefix}.latestTransactionAt`] = isoOfSeconds(latest);
  return { credential, latest };
}

export async function collectSourceHealth({ config, clients }, now = new Date()) {
  const details = { accountCount: config.accounts.length, apiVersion: config.apiVersion, timeZone: config.timeZone };
  const problems = [];
  let credential = "valid";
  let latestSeconds = null;
  for (const account of config.accounts) {
    const result = await probeAccount(clients[account.key], account, details, problems);
    if (CREDENTIAL_RANK[result.credential] > CREDENTIAL_RANK[credential]) credential = result.credential;
    if (result.latest !== null && (latestSeconds === null || result.latest > latestSeconds)) latestSeconds = result.latest;
  }
  return {
    contractVersion: CONTRACT_VERSION,
    ok: problems.length === 0,
    checkedAt: now.toISOString(),
    credential: { state: credential, expiresAt: null },
    coverage: { from: null, to: null },
    latestDataAt: isoOfSeconds(latestSeconds),
    details: Object.fromEntries(Object.entries(details).map(([key, value]) => [key, typeof value === "string" ? redact(value) : value])),
    problems: problems.map((problem) => redact(problem)),
  };
}

function coverageStatus(window, timeZone, truncated, oldestSeconds) {
  if (!truncated || oldestSeconds === null) return null;
  const coverageMs = oldestSeconds * 1000;
  if (coverageMs > dayStartMs(addDays(window.to, 1), timeZone) - 1) return "unknown";
  return coverageMs > dayStartMs(window.from, timeZone) ? "partial" : null;
}

function windowPoint(window, { value, today, timeZone, truncated = false, oldestSeconds = null, forcePartial = false, groupOk = true }) {
  const base = { from: window.from, to: window.to };
  if (!groupOk) return { ...base, value: null, completeness: "unknown" };
  const coverage = coverageStatus(window, timeZone, truncated, oldestSeconds);
  if (coverage === "unknown") return { ...base, value: null, completeness: "unknown" };
  const partial = coverage === "partial" || forcePartial || isPartialWindow(window, today);
  return { ...base, value, completeness: partial ? "partial" : "complete" };
}

function oldestOf(values) {
  const finite = values.filter((value) => Number.isFinite(value));
  return finite.length === 0 ? null : Math.min(...finite);
}

function addTo(map, key, field, amount) {
  const entry = map.get(key) ?? {};
  const current = entry[field] ?? 0;
  const next = current === null ? null : current + amount;
  entry[field] = next !== null && isSafeMinor(next) ? next : null;
  map.set(key, entry);
}

function unknownPoint(window) {
  return { from: window.from, to: window.to, value: null, completeness: "unknown" };
}

function sealPoint(point) {
  const valid = point.value === null || (typeof point.value === "number" && Number.isFinite(point.value));
  if (!valid || point.value === null || point.completeness === "unknown") return { ...point, value: null, completeness: "unknown" };
  return point;
}

async function attempt(fn, resource, account, notes) {
  try {
    return { ok: true, value: await fn() };
  } catch (error) {
    notes.push(`${account.key}: ${resource} query failed (${errorClass(error)})`);
    return { ok: false, value: null };
  }
}

async function accountSeries(account, context) {
  const { config, clients, range, windows, today, notes } = context;
  const client = clients[account.key];
  const timeZone = config.timeZone;
  const accountProject = account.project ?? UNATTRIBUTED;
  const combos = new Map();
  const money = new Map();
  const counts = new Map();
  const payouts = new Map();
  const track = (currency, app) => {
    const project = projectFor(config, account, app);
    combos.set(`${currency}|${project}`, { currency, project });
    return `${currency}|${project}`;
  };

  const revenue = await attempt(() => collectRevenue(client, config, range, "month"), "balance_transactions", account, notes);
  if (revenue.ok) {
    const data = revenue.value;
    for (const row of data.rows) {
      const base = track(row.currency, row.app === UNATTRIBUTED ? null : row.app);
      for (const metric of MONEY_METRICS) addTo(money, `${base}|${row.bucket}`, metric, row[metric]);
    }
    for (const row of data.payouts) addTo(payouts, `${row.currency}|${row.bucket}`, "payouts", row.payouts);
    for (const warning of data.warnings) notes.push(`${account.key}: ${warning}`);
    if (data.truncated) {
      notes.push(`${account.key}: balance transaction list truncated after ${data.transactionCount} items, older months are partial or unknown`);
    }
    const ignored = Object.entries(data.ignored);
    if (ignored.length > 0) {
      notes.push(`${account.key}: balance transactions in other categories were not counted: ${ignored.map(([name, count]) => `${name} (${count})`).join(", ")}`);
    }
  }

  const subscriptions = await attempt(() => collectSubscriptions(client, config), "subscriptions", account, notes);
  const point = new Map();
  if (subscriptions.ok) {
    const data = subscriptions.value;
    const inRange = (seconds) => {
      if (seconds === null) return false;
      const day = dayOf(seconds * 1000, timeZone);
      return day >= range.from && day <= range.to;
    };
    let unrecognized = 0;
    for (const item of data.subscriptions) {
      if (item.status === "other") unrecognized += 1;
      const base = track(item.currency, item.app);
      if (!NEVER_STARTED.has(item.status) && inRange(item.createdSeconds)) {
        addTo(counts, `${base}|${bucketOf(item.createdSeconds, timeZone, "month")}`, "subscriptions_new", 1);
      }
      if (item.status === "canceled" && inRange(item.endedSeconds)) {
        addTo(counts, `${base}|${bucketOf(item.endedSeconds, timeZone, "month")}`, "subscriptions_canceled", 1);
      }
      if (item.status === "active") {
        addTo(point, base, "active", 1);
        if (item.mrrUnknown) addTo(point, base, "mrrUnknown", 1);
        else addTo(point, base, "mrr", item.monthlyMinor);
      }
      if (item.status === "trialing") addTo(point, base, "trialing", 1);
      if (item.status === "past_due") addTo(point, base, "pastDue", 1);
    }
    if (unrecognized > 0) {
      notes.push(`${account.key}: ${unrecognized} subscription${unrecognized === 1 ? "" : "s"} with an unrecognized status were not counted in any status series`);
    }
    for (const warning of data.warnings) notes.push(`${account.key}: ${warning}`);
    if (data.truncated) notes.push(`${account.key}: subscription list truncated, counts of older subscriptions are partial or unknown`);
  }

  const invoices = await attempt(() => collectFailedPayments(client, config, range), "invoices", account, notes);
  if (invoices.ok) {
    const data = invoices.value;
    if (data.unrecognizedStatus > 0) {
      notes.push(`${account.key}: ${data.unrecognizedStatus} invoice${data.unrecognizedStatus === 1 ? "" : "s"} with an unrecognized status were not counted as failed payments`);
    }
    for (const failure of data.failures) {
      const base = track(failure.currency, failure.app);
      addTo(counts, `${base}|${bucketOf(failure.createdSeconds, timeZone, "month")}`, "payments_failed", 1);
    }
    for (const warning of data.warnings) notes.push(`${account.key}: ${warning}`);
    if (data.truncated) notes.push(`${account.key}: invoice list truncated, failed payments of older months are partial or unknown`);
  }

  const oldestMoney = revenue.ok && revenue.value.truncated ? revenue.value.oldestCreatedSeconds : null;
  const monthly = (window, base, cells, field, unitCurrency, group, meta) => {
    const cell = cells.get(`${base}|${window.key}`)?.[field];
    if (cell === null) return unknownPoint(window);
    const value = cell ?? 0;
    const converted = unitCurrency === null ? value : toMajor(value, unitCurrency);
    return windowPoint(window, { value: converted, today, timeZone, groupOk: group.ok, ...meta });
  };
  const series = [];
  const make = (metric, unit, currency, project, points) => {
    if (points.length === 0) return;
    series.push({ metric, unit, dimensions: { project, account: account.key, currency }, points });
  };
  const moneyMeta = { truncated: revenue.ok && revenue.value.truncated, oldestSeconds: oldestMoney };
  const subsTruncated = subscriptions.ok && subscriptions.value.truncated;
  const oldestSubscription = subsTruncated ? oldestOf(subscriptions.value.subscriptions.map((item) => item.createdSeconds)) : null;
  const invoiceTruncated = invoices.ok && invoices.value.truncated;
  const invoiceMeta = { truncated: invoiceTruncated, oldestSeconds: invoiceTruncated ? invoices.value.oldestCreatedSeconds : null };
  const showPoint = today >= range.from && today <= range.to;
  for (const { currency, project } of [...combos.values()].sort((a, b) => `${a.project}|${a.currency}`.localeCompare(`${b.project}|${b.currency}`))) {
    const base = `${currency}|${project}`;
    for (const metric of MONEY_METRICS) {
      make(metric, currency, currency, project, windows.map((window) => monthly(window, base, money, metric, currency, revenue, moneyMeta)));
    }
    make("subscriptions_new", "subscriptions", currency, project, windows.map((window) =>
      monthly(window, base, counts, "subscriptions_new", null, subscriptions, { truncated: subsTruncated, oldestSeconds: oldestSubscription })));
    make("subscriptions_canceled", "subscriptions", currency, project, windows.map((window) =>
      monthly(window, base, counts, "subscriptions_canceled", null, subscriptions, { forcePartial: subsTruncated })));
    make("payments_failed", "payments", currency, project, windows.map((window) =>
      monthly(window, base, counts, "payments_failed", null, invoices, invoiceMeta)));
    if (showPoint) {
      const entry = point.get(base) ?? {};
      const mrrKnown = subscriptions.ok && (entry.mrrUnknown ?? 0) === 0 && entry.mrr !== null;
      const known = (value) => (subscriptions.ok ? value : null);
      const completeness = subscriptions.ok ? "partial" : "unknown";
      const pointOf = (value, ok = subscriptions.ok) => [{ from: today, to: today, value: ok ? value : null, completeness: ok ? completeness : "unknown" }];
      make("subscriptions_active", "subscriptions", currency, project, pointOf(known(entry.active ?? 0)));
      make("subscriptions_trialing", "subscriptions", currency, project, pointOf(known(entry.trialing ?? 0)));
      make("subscriptions_past_due", "subscriptions", currency, project, pointOf(known(entry.pastDue ?? 0)));
      make("mrr", currency, currency, project, pointOf(toMajor(entry.mrr ?? 0, currency), mrrKnown));
      if (subscriptions.ok && !mrrKnown) {
        const count = entry.mrrUnknown ?? 0;
        notes.push(
          count > 0
            ? `${account.key}: mrr unknown for ${count} active subscription${count === 1 ? "" : "s"} with tiered, metered, incomplete or no flat unit amount prices (project ${project}, currency ${currency})`
            : `${account.key}: mrr unknown because the sum is out of range (project ${project}, currency ${currency})`
        );
      }
    }
  }
  const payoutCurrencies = new Set([...combos.values()].map((combo) => combo.currency));
  for (const key of payouts.keys()) payoutCurrencies.add(key.split("|")[0]);
  for (const currency of [...payoutCurrencies].sort()) {
    make("payouts", currency, currency, accountProject, windows.map((window) =>
      monthly(window, currency, payouts, "payouts", currency, revenue, moneyMeta)));
  }
  return series.map((entry) => ({ ...entry, points: entry.points.map(sealPoint) }));
}

function seriesKey(series) {
  const { project, account, currency } = series.dimensions;
  return `${project}|${account}|${currency}|${series.metric}`;
}

export async function collectSourceSnapshot({ config, clients }, { from, to }, now = new Date()) {
  const range = parseRange(from, to);
  const windows = monthWindows(range.from, range.to);
  const today = dayOf(now.getTime(), config.timeZone);
  const notes = [];
  const series = [];
  const context = { config, clients, range, windows, today, notes };
  for (const account of config.accounts) series.push(...(await accountSeries(account, context)));
  series.sort((a, b) => {
    const keyA = seriesKey(a);
    const keyB = seriesKey(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  notes.sort();
  const cleanNotes = notes.map((note) => redact(note));
  const period = {
    from: new Date(dayStartMs(range.from, config.timeZone)).toISOString(),
    to: new Date(dayStartMs(addDays(range.to, 1), config.timeZone) - 1000).toISOString(),
  };
  const revision = createHash("sha256").update(JSON.stringify({ period, series })).digest("hex");
  return {
    contractVersion: CONTRACT_VERSION,
    revision,
    period,
    generatedAt: now.toISOString(),
    series,
    rawRef: null,
    notes: cleanNotes,
  };
}
