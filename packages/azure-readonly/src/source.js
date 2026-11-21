import { createHash } from "node:crypto";
import { NEUTRAL_SETTINGS } from "./config.js";
import { queryWithFallback, parseRange } from "./cost.js";
import { buildContext, probeFeatures, runCollectors } from "./features.js";
import { codeOf, createMemo, dayKeyOf, diffDays, messageOf, monthKeyOf, monthWindows, pointsFor, seriesSortKey, valueOf } from "./series-util.js";
import { withRetry } from "./util.js";

export const CONTRACT_VERSION = 1;

const EXPIRED_PATTERN = /expired|AADSTS700082|AADSTS70043|AADSTS50173|AADSTS7000222|az login|Please run/i;
const CLI_MISSING_PATTERN = /Azure CLI could not be found|Azure CLI not found|az(\.cmd|\.exe)?'? is not recognized|az: (command )?not found|spawn az(\.cmd)? ENOENT/i;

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

function creditFacts(org, config, now) {
  const facts = { [`${org}.credit.configured`]: Boolean(config.credit) };
  if (config.credit) {
    facts[`${org}.credit.end`] = config.credit.end;
    facts[`${org}.credit.daysRemaining`] =
      config.credit.end === null ? null : Math.max(0, diffDays(dayKeyOf(now), config.credit.end));
  }
  return facts;
}

export async function collectSourceHealth(clientManager, now = new Date(), settings = NEUTRAL_SETTINGS) {
  const targets = listTargets(clientManager);
  const details = {};
  const problems = [];
  let allAuthenticated = true;
  let expired = false;
  for (const org of clientManager.getOrganizations()) {
    details[`${org.key}.authMode`] = clientManager.getConfig(org.key).authMode || "sp";
    Object.assign(details, creditFacts(org.key, clientManager.getConfig(org.key), now));
  }
  for (const target of targets) {
    const result = await checkTarget(clientManager, target);
    Object.assign(details, result.facts);
    problems.push(...result.problems);
    if (result.authError === null) {
      const ctx = buildContext(clientManager, {
        org: target.org,
        subscriptionId: target.subscriptionId,
        fromDate: now,
        toDate: now,
        now,
        settings,
      });
      Object.assign(details, await probeFeatures(ctx));
    }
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

export async function collectSourceSnapshot(clientManager, { from, to }, now = new Date(), settings = NEUTRAL_SETTINGS) {
  const { fromDate, toDate } = parseRange(from, to);
  const windows = monthWindows(fromDate, toDate);
  const today = now.toISOString().slice(0, 10);
  const series = [];
  const notes = [];
  const memo = createMemo();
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
  for (const { org, subscriptionId } of listTargets(clientManager)) {
    const ctx = buildContext(clientManager, { org, subscriptionId, fromDate, toDate, now, settings, memo });
    const extra = await runCollectors(ctx);
    series.push(...extra.series);
    notes.push(...extra.notes);
  }
  series.sort((a, b) => {
    const keyA = seriesSortKey(a);
    const keyB = seriesSortKey(b);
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
