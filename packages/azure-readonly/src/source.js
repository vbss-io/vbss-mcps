import { createHash } from "node:crypto";
import { NEUTRAL_SETTINGS } from "./config.js";
import { queryWithFallback, parseRange } from "./cost.js";
import { createBudget, createGate } from "./cost-gate.js";
import { recordMainTotals } from "./credit.js";
import { classifyError, describeFailure } from "./errors.js";
import { buildContext, gateFor, pacingOf, probeFeatures, runCollectors } from "./features.js";
import { safeEnum, safeLabel, safeName, safeQuotaId } from "./safe.js";
import { codeOf, createMemo, dayKeyOf, diffDays, monthKeyOf, monthWindows, pointsFor, seriesSortKey, valueOf } from "./series-util.js";

export const CONTRACT_VERSION = 1;

const SUBSCRIPTION_STATES = ["Enabled", "Disabled", "Warned", "PastDue", "Deleted"];
const EXPIRED_PATTERN = /expired|AADSTS700082|AADSTS70043|AADSTS50173|AADSTS7000222|az login|Please run/i;
const CLI_MISSING_PATTERN = /Azure CLI could not be found|Azure CLI not found|az(\.cmd|\.exe)?'? is not recognized|az: (command )?not found|spawn az(\.cmd)? ENOENT/i;

function listTargets(clientManager) {
  return clientManager.getOrganizations().flatMap((org) =>
    clientManager.getSubscriptionIds(org.key).map((subscriptionId) => ({ org: org.key, subscriptionId }))
  );
}

async function checkTarget(clientManager, { org, subscriptionId }, pacing, budget) {
  const facts = {};
  const problems = [];
  const prefix = `${org}.${subscriptionId}`;
  let clients;
  let gate = null;
  let authError = null;
  try {
    clients = clientManager.getClients(org);
    const boot = createGate(pacing, `boot:${org}`, budget);
    const sub = await boot.retry(() => clients.subscriptions.subscriptions.get(subscriptionId));
    gate = await gateFor(clientManager, org, subscriptionId, pacing, budget, sub);
    facts[`${prefix}.displayName`] = sub.displayName === undefined || sub.displayName === null ? null : safeName(sub.displayName);
    facts[`${prefix}.state`] = sub.state === undefined || sub.state === null ? null : safeEnum(sub.state, SUBSCRIPTION_STATES);
    const quotaId = sub.subscriptionPolicies?.quotaId;
    facts[`${prefix}.quotaId`] = quotaId === undefined || quotaId === null ? null : safeQuotaId(quotaId);
  } catch (error) {
    authError = error;
    const authClass = classifyError(error, { resource: "subscription" });
    problems.push(`${org}/${subscriptionId}: authentication failed: ${authClass}`);
    facts[`${prefix}.authError`] = authClass;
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
      await gate.run(1, () => clients.costManagement.query.usage(`subscriptions/${subscriptionId}`, query));
      facts[`${prefix}.costQueryOk`] = true;
    } catch (error) {
      const costClass = describeFailure(error, "cost", { resource: "cost management" }).errorClass;
      facts[`${prefix}.costQueryOk`] = false;
      facts[`${prefix}.costErrorCode`] = codeOf(error);
      facts[`${prefix}.costError`] = costClass;
      if (costClass !== "throttled") {
        problems.push(`${org}/${subscriptionId}: cost query failed (${codeOf(error) ?? "no code"}): ${costClass}`);
      }
    }
  } else {
    facts[`${prefix}.costQueryOk`] = false;
    facts[`${prefix}.costError`] = "skipped: authentication failed";
  }
  return { authError, facts, problems, gate };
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
  const pacing = pacingOf(settings);
  const budget = createBudget(pacing);
  const details = {};
  const problems = [];
  let allAuthenticated = true;
  let expired = false;
  for (const org of clientManager.getOrganizations()) {
    details[`${org.key}.authMode`] = clientManager.getConfig(org.key).authMode || "sp";
    Object.assign(details, creditFacts(org.key, clientManager.getConfig(org.key), now));
  }
  for (const target of targets) {
    const result = await checkTarget(clientManager, target, pacing, budget);
    const gate = result.gate;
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
        pacing,
        budget,
        gate,
      });
      Object.assign(details, await probeFeatures(ctx));
    }
    if (result.authError !== null) {
      allAuthenticated = false;
      const message = String(result.authError?.message ?? result.authError);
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
    const service = row.ServiceName === undefined || row.ServiceName === null ? "unknown" : safeLabel(row.ServiceName);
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
  const pacing = pacingOf(settings);
  const budget = createBudget(pacing);
  const monthLocal = new Map();
  const gates = new Map();
  const gateOf = async (org, subscriptionId) => {
    const key = `${org}|${subscriptionId}`;
    if (!gates.has(key)) gates.set(key, await gateFor(clientManager, org, subscriptionId, pacing, budget));
    return gates.get(key);
  };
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
      const scope = `subscriptions/${subscriptionId}`;
      const result = await queryWithFallback(
        clients.costManagement,
        scope,
        {
          costType: "ActualCost",
          granularity: "Monthly",
          groupBy: ["ServiceName"],
          fromDate,
          toDate,
        },
        { gate: await gateOf(org, subscriptionId), richSupport: pacing.richSupport }
      );
      recordMainTotals({ pacing, monthLocal, fromDate, toDate, todayKey: today }, scope, result.rows, result.truncated);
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
      const costClass = describeFailure(error, "cost", { resource: "cost management" }).errorClass;
      notes.push(`${label}: cost query failed (${codeOf(error) ?? "no code"}): ${costClass}`);
      series.push(emptySeries("unknown"));
    }
  }
  for (const { org, subscriptionId } of listTargets(clientManager)) {
    const ctx = buildContext(clientManager, { org, subscriptionId, fromDate, toDate, now, settings, memo, pacing, budget, gate: await gateOf(org, subscriptionId), monthLocal });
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
