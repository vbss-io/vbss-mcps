import { createHash } from "node:crypto";
import { queryWithFallback, parseRange, pickCurrency } from "./cost.js";
import { withRetry } from "./util.js";

export const CONTRACT_VERSION = 1;

const EXPIRED_PATTERN = /expired|AADSTS700082|AADSTS70043|AADSTS50173|AADSTS7000222|az login|Please run/i;
const CLI_MISSING_PATTERN = /Azure CLI could not be found|Azure CLI not found|az(\.cmd|\.exe)?'? is not recognized|az: (command )?not found|spawn az(\.cmd)? ENOENT/i;
const LAG_DAYS = 3;

function messageOf(error) {
  return error?.message ? String(error.message) : String(error);
}

function codeOf(error) {
  const code = error?.code ?? error?.statusCode ?? null;
  return code === null ? null : String(code);
}

function listTargets(clientManager) {
  return clientManager.getOrganizations().flatMap((org) =>
    clientManager.getSubscriptionIds(org.key).map((subscriptionId) => ({ org: org.key, subscriptionId }))
  );
}

async function checkTarget(clientManager, { org, subscriptionId }) {
  const facts = {};
  const problems = [];
  const prefix = `${org}.${subscriptionId}`;
  let clients;
  let authError = null;
  try {
    clients = clientManager.getClients(org);
    const sub = await clients.subscriptions.subscriptions.get(subscriptionId);
    facts[`${prefix}.displayName`] = sub.displayName ?? null;
    facts[`${prefix}.state`] = sub.state ?? null;
    facts[`${prefix}.quotaId`] = sub.subscriptionPolicies?.quotaId ?? null;
  } catch (error) {
    authError = error;
    problems.push(`${org}/${subscriptionId}: authentication failed: ${messageOf(error)}`);
    facts[`${prefix}.authError`] = messageOf(error);
  }
  facts[`${prefix}.authOk`] = authError === null;
  if (authError === null) {
    const query = {
      type: "ActualCost",
      timeframe: "MonthToDate",
      dataset: {
        granularity: "None",
        aggregation: { totalCost: { name: "PreTaxCost", function: "Sum" } },
      },
    };
    try {
      await withRetry(() => clients.costManagement.query.usage(`subscriptions/${subscriptionId}`, query));
      facts[`${prefix}.costQueryOk`] = true;
    } catch (error) {
      facts[`${prefix}.costQueryOk`] = false;
      facts[`${prefix}.costErrorCode`] = codeOf(error);
      facts[`${prefix}.costError`] = messageOf(error);
      problems.push(`${org}/${subscriptionId}: cost query failed (${codeOf(error) ?? "no code"}): ${messageOf(error)}`);
    }
  } else {
    facts[`${prefix}.costQueryOk`] = false;
    facts[`${prefix}.costError`] = "skipped: authentication failed";
  }
  return { authError, facts, problems };
}

export async function collectSourceHealth(clientManager, now = new Date()) {
  const targets = listTargets(clientManager);
  const details = {};
  const problems = [];
  let allAuthenticated = true;
  let expired = false;
  for (const org of clientManager.getOrganizations()) {
    details[`${org.key}.authMode`] = clientManager.getConfig(org.key).authMode || "sp";
  }
  for (const target of targets) {
    const result = await checkTarget(clientManager, target);
    Object.assign(details, result.facts);
    problems.push(...result.problems);
    if (result.authError !== null) {
      allAuthenticated = false;
      const message = messageOf(result.authError);
      if (CLI_MISSING_PATTERN.test(message)) {
        problems.push(`${target.org}/${target.subscriptionId}: Azure CLI not found on PATH`);
      } else if (EXPIRED_PATTERN.test(message)) {
        expired = true;
      }
    }
  }
  details.subscriptionCount = targets.length;
  let state = "valid";
  if (expired) state = "expired";
  else if (!allAuthenticated) state = "unknown";
  return {
    contractVersion: CONTRACT_VERSION,
    ok: allAuthenticated,
    checkedAt: now.toISOString(),
    credential: { state, expiresAt: null },
    coverage: { from: null, to: null },
    latestDataAt: null,
    details,
    problems,
  };
}

function monthWindows(fromDate, toDate) {
  const windows = [];
  let year = fromDate.getUTCFullYear();
  let month = fromDate.getUTCMonth();
  for (;;) {
    const monthStart = new Date(Date.UTC(year, month, 1));
    if (monthStart > toDate) break;
    const monthEnd = new Date(Date.UTC(year, month + 1, 0, 23, 59, 59));
    const calendarEnd = monthEnd.toISOString().slice(0, 10);
    const start = monthStart < fromDate ? fromDate : monthStart;
    const end = monthEnd > toDate ? toDate : monthEnd;
    windows.push({
      key: `${year}-${String(month + 1).padStart(2, "0")}`,
      from: start.toISOString().slice(0, 10),
      to: end.toISOString().slice(0, 10),
      calendarEnd,
    });
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return windows;
}

function monthKeyOf(row) {
  const billing = row.BillingMonth;
  if (billing instanceof Date) return billing.toISOString().slice(0, 7);
  if (typeof billing === "string" && billing.length >= 7) return billing.slice(0, 7);
  const usage = row.UsageDate;
  if (usage !== undefined && usage !== null) {
    const text = String(usage);
    if (text.length >= 6) return `${text.slice(0, 4)}-${text.slice(4, 6)}`;
  }
  return null;
}

function valueOf(row) {
  for (const column of ["PreTaxCost", "Cost", "CostInBillingCurrency"]) {
    if (typeof row[column] === "number") {
      return { value: row[column], unit: pickCurrency(row) ?? "unknown" };
    }
  }
  if (typeof row.CostUSD === "number") return { value: row.CostUSD, unit: "USD" };
  return null;
}

function isPartial(window, today) {
  if (window.calendarEnd >= today) return true;
  const threshold = new Date(`${today}T00:00:00Z`);
  threshold.setUTCDate(threshold.getUTCDate() - LAG_DAYS);
  return window.to >= threshold.toISOString().slice(0, 10);
}

function pointsFor(windows, byMonth, today) {
  return windows.map((window) => {
    const value = byMonth.get(window.key);
    if (value === undefined) {
      return { from: window.from, to: window.to, value: null, completeness: "unknown" };
    }
    return {
      from: window.from,
      to: window.to,
      value,
      completeness: isPartial(window, today) ? "partial" : "complete",
    };
  });
}

function groupRows(rows) {
  const services = new Map();
  for (const row of rows) {
    const month = monthKeyOf(row);
    const picked = valueOf(row);
    if (!month || !picked) continue;
    const service = row.ServiceName ?? "unknown";
    if (!services.has(service)) services.set(service, { unit: picked.unit, months: new Map() });
    const entry = services.get(service);
    entry.months.set(month, (entry.months.get(month) ?? 0) + picked.value);
  }
  return services;
}

function seriesKey(series) {
  const { organization, subscriptionId, service } = series.dimensions;
  return `${organization}|${subscriptionId}|${service}`;
}

export async function collectSourceSnapshot(clientManager, { from, to }, now = new Date()) {
  const { fromDate, toDate } = parseRange(from, to);
  const windows = monthWindows(fromDate, toDate);
  const today = now.toISOString().slice(0, 10);
  const series = [];
  const notes = [];
  for (const { org, subscriptionId } of listTargets(clientManager)) {
    const label = `${org}/${subscriptionId}`;
    const emptySeries = (unit) => ({
      metric: "cost",
      unit,
      dimensions: { organization: org, subscriptionId, service: "*" },
      points: pointsFor(windows, new Map(), today),
    });
    try {
      const clients = clientManager.getClients(org);
      const result = await queryWithFallback(clients.costManagement, `subscriptions/${subscriptionId}`, {
        costType: "ActualCost",
        granularity: "Monthly",
        groupBy: ["ServiceName"],
        fromDate,
        toDate,
      });
      if (result.truncated) {
        notes.push(
          result.truncationReason === "unfollowable-link"
            ? `${label}: cost results incomplete, the continuation link was not followed because it did not point to the expected Cost Management query endpoint, totals may be incomplete`
            : `${label}: cost results truncated after ${result.pages} pages, totals may be incomplete`
        );
      }
      if (result.fellBack) {
        notes.push(`${label}: richer cost aggregation rejected, used PreTaxCost only`);
      }
      const services = groupRows(result.rows);
      if (services.size === 0) {
        notes.push(`${label}: no cost rows returned for the period`);
        series.push(emptySeries(result.currency ?? "unknown"));
        continue;
      }
      for (const [service, entry] of services) {
        series.push({
          metric: "cost",
          unit: entry.unit,
          dimensions: { organization: org, subscriptionId, service },
          points: pointsFor(windows, entry.months, today),
        });
      }
    } catch (error) {
      notes.push(`${label}: cost query failed (${codeOf(error) ?? "no code"}): ${messageOf(error)}`);
      series.push(emptySeries("unknown"));
    }
  }
  series.sort((a, b) => {
    const keyA = seriesKey(a);
    const keyB = seriesKey(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  const period = { from: fromDate.toISOString(), to: toDate.toISOString() };
  const revision = createHash("sha256").update(JSON.stringify({ period, series })).digest("hex");
  return {
    contractVersion: CONTRACT_VERSION,
    revision,
    period,
    generatedAt: now.toISOString(),
    series,
    rawRef: null,
    notes,
  };
}
