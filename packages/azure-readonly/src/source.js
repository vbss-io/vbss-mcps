import { createHash } from "node:crypto";
import { NEUTRAL_SETTINGS } from "./config.js";
import { queryWithFallback, parseRange } from "./cost.js";
import { createBudget, createGate } from "./cost-gate.js";
import { recordMainTotals } from "./credit.js";
import { createCallScope, currentScope, HEALTH_BUDGET_MS, MAX_CONCURRENCY, mapLimit, SNAPSHOT_BUDGET_MS } from "./deadline.js";
import { classifyError, describeFailure } from "./errors.js";
import {
  abandonedSeries,
  buildContext,
  COLLECTOR_COUNT,
  featureKeys,
  gateFor,
  pacingOf,
  probeFeatures,
  runCollectors,
  SKIPPED_BUDGET,
} from "./features.js";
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

function commitIfLive(write) {
  if (currentScope()?.expired !== true) write();
}

function budgetNote(org, count) {
  return `${org}: time budget exhausted (${count} not collected)`;
}

function countByOrg(counts, org, amount) {
  if (amount > 0) counts.set(org, (counts.get(org) ?? 0) + amount);
}

async function checkAuth(clientManager, { org, subscriptionId }, pacing, budget, state) {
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
  commitIfLive(() => {
    state.auth = { authError, facts, problems };
  });
  return { authError, gate, clients };
}

async function checkCost({ org, subscriptionId }, auth, state) {
  const facts = {};
  const problems = [];
  const prefix = `${org}.${subscriptionId}`;
  if (auth.authError === null) {
    const query = {
      type: "ActualCost",
      timeframe: "MonthToDate",
      dataset: {
        granularity: "None",
        aggregation: { totalCost: { name: "PreTaxCost", function: "Sum" } },
      },
    };
    try {
      await auth.gate.once(1, () => auth.clients.costManagement.query.usage(`subscriptions/${subscriptionId}`, query));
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
  commitIfLive(() => {
    state.cost = { facts, problems };
  });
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

function skippedFacts(target, config, state) {
  const prefix = `${target.org}.${target.subscriptionId}`;
  const facts = {};
  let missing = 0;
  if (state.auth === null) {
    facts[`${prefix}.authOk`] = null;
    missing += 1;
  }
  if (state.cost === null) {
    facts[`${prefix}.costQueryOk`] = null;
    facts[`${prefix}.costError`] = SKIPPED_BUDGET;
    missing += 1;
  }
  const authFailed = state.auth !== null && state.auth.authError !== null;
  if (!authFailed) {
    for (const { key, value } of featureKeys(target.org, target.subscriptionId, config)) {
      if (state.probes.done.has(key)) continue;
      facts[key] = value ?? SKIPPED_BUDGET;
      if (value === undefined) missing += 1;
    }
  }
  return { facts, missing };
}

export async function collectSourceHealth(clientManager, now = new Date(), settings = NEUTRAL_SETTINGS, options = {}) {
  const scope = createCallScope({
    budgetMs: options.budgetMs ?? HEALTH_BUDGET_MS,
    concurrency: options.concurrency ?? MAX_CONCURRENCY,
  });
  try {
    return await scope.run(() => healthWithin(clientManager, now, settings, scope));
  } finally {
    scope.dispose();
  }
}

async function healthWithin(clientManager, now, settings, scope) {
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
  const states = targets.map(() => ({ auth: null, cost: null, probes: { done: new Map() } }));

  async function runTarget(target, state) {
    const auth = await checkAuth(clientManager, target, pacing, budget, state);
    const cost = checkCost(target, auth, state);
    if (auth.authError === null) {
      const ctx = buildContext(clientManager, {
        org: target.org,
        subscriptionId: target.subscriptionId,
        fromDate: now,
        toDate: now,
        now,
        settings,
        pacing,
        budget,
        gate: auth.gate,
      });
      await probeFeatures(ctx, state.probes);
    }
    await cost;
  }

  await Promise.race([
    mapLimit(targets, scope.limiter.limit, (target, index) => runTarget(target, states[index])),
    scope.expiredPromise,
  ]);

  const unresolved = new Map();
  targets.forEach((target, index) => {
    const state = states[index];
    const config = clientManager.getConfig(target.org);
    const skipped = skippedFacts(target, config, state);
    if (state.auth) {
      Object.assign(details, state.auth.facts);
      problems.push(...state.auth.problems);
    }
    if (state.cost) {
      Object.assign(details, state.cost.facts);
      problems.push(...state.cost.problems);
    }
    for (const { key } of featureKeys(target.org, target.subscriptionId, config)) {
      if (state.probes.done.has(key)) Object.assign(details, state.probes.done.get(key));
    }
    Object.assign(details, skipped.facts);
    if (state.auth === null) {
      allAuthenticated = false;
      countByOrg(unresolved, target.org, skipped.missing);
    } else if (state.auth.authError !== null) {
      allAuthenticated = false;
      const message = String(state.auth.authError?.message ?? state.auth.authError);
      if (CLI_MISSING_PATTERN.test(message)) {
        problems.push(`${target.org}/${target.subscriptionId}: Azure CLI not found on PATH`);
      } else if (EXPIRED_PATTERN.test(message)) {
        expired = true;
      }
    }
  });
  for (const [org, count] of unresolved) problems.push(budgetNote(org, count));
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

export async function collectSourceSnapshot(clientManager, { from, to }, now = new Date(), settings = NEUTRAL_SETTINGS, options = {}) {
  const { fromDate, toDate } = parseRange(from, to);
  const scope = createCallScope({
    budgetMs: options.budgetMs ?? SNAPSHOT_BUDGET_MS,
    concurrency: options.concurrency ?? MAX_CONCURRENCY,
  });
  try {
    return await scope.run(() => snapshotWithin(clientManager, { fromDate, toDate }, now, settings, scope));
  } finally {
    scope.dispose();
  }
}

async function snapshotWithin(clientManager, { fromDate, toDate }, now, settings, scope) {
  const windows = monthWindows(fromDate, toDate);
  const today = now.toISOString().slice(0, 10);
  const memo = createMemo();
  const pacing = pacingOf(settings);
  const budget = createBudget(pacing);
  const monthLocal = new Map();
  const gates = new Map();
  const gateOf = (org, subscriptionId) => {
    const key = `${org}|${subscriptionId}`;
    if (!gates.has(key)) gates.set(key, gateFor(clientManager, org, subscriptionId, pacing, budget));
    return gates.get(key);
  };
  const targets = listTargets(clientManager);
  const slots = targets.map(() => ({ cost: null, collectors: new Array(COLLECTOR_COUNT).fill(null), ctx: null }));
  const emptySeries = ({ org, subscriptionId }, unit) => ({
    metric: "cost",
    unit,
    dimensions: { organization: org, subscriptionId, service: "*" },
    points: pointsFor(windows, new Map(), today),
  });

  async function costPhase({ org, subscriptionId }) {
    const label = `${org}/${subscriptionId}`;
    const series = [];
    const notes = [];
    try {
      const clients = clientManager.getClients(org);
      const scopeId = `subscriptions/${subscriptionId}`;
      const result = await queryWithFallback(
        clients.costManagement,
        scopeId,
        {
          costType: "ActualCost",
          granularity: "Monthly",
          groupBy: ["ServiceName"],
          fromDate,
          toDate,
        },
        { gate: await gateOf(org, subscriptionId), richSupport: pacing.richSupport }
      );
      recordMainTotals({ pacing, monthLocal, fromDate, toDate, todayKey: today }, scopeId, result.rows, result.truncated);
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
        series.push(emptySeries({ org, subscriptionId }, result.currency ?? "unknown"));
      } else {
        for (const [service, entry] of services) {
          series.push({
            metric: "cost",
            unit: entry.unit,
            dimensions: { organization: org, subscriptionId, service },
            points: pointsFor(windows, entry.months, today),
          });
        }
      }
    } catch (error) {
      const costClass = describeFailure(error, "cost", { resource: "cost management" }).errorClass;
      notes.push(`${label}: cost query failed (${codeOf(error) ?? "no code"}): ${costClass}`);
      series.push(emptySeries({ org, subscriptionId }, "unknown"));
    }
    return { series, notes };
  }

  async function runTarget(target, slot) {
    const { org, subscriptionId } = target;
    const cost = await costPhase(target);
    commitIfLive(() => {
      slot.cost = cost;
    });
    const ctx = buildContext(clientManager, {
      org,
      subscriptionId,
      fromDate,
      toDate,
      now,
      settings,
      memo,
      pacing,
      budget,
      gate: await gateOf(org, subscriptionId),
      monthLocal,
    });
    commitIfLive(() => {
      slot.ctx = ctx;
    });
    await runCollectors(ctx, (index, result) =>
      commitIfLive(() => {
        slot.collectors[index] = result;
      })
    );
  }

  await Promise.race([
    mapLimit(targets, scope.limiter.limit, (target, index) => runTarget(target, slots[index])),
    scope.expiredPromise,
  ]);

  const series = [];
  const notes = [];
  const unfinished = new Map();
  targets.forEach((target, index) => {
    const slot = slots[index];
    if (slot.cost === null) {
      series.push(emptySeries(target, "unknown"));
      countByOrg(unfinished, target.org, 1);
    } else {
      series.push(...slot.cost.series);
    }
  });
  const costNotes = slots.flatMap((slot) => slot.cost?.notes ?? []);
  const collectorNotes = [];
  targets.forEach((target, index) => {
    const slot = slots[index];
    let context = slot.ctx;
    slot.collectors.forEach((result, collector) => {
      if (result !== null) {
        series.push(...result.series);
        collectorNotes.push(...result.notes);
        return;
      }
      countByOrg(unfinished, target.org, 1);
      try {
        context ??= buildContext(clientManager, {
          org: target.org,
          subscriptionId: target.subscriptionId,
          fromDate,
          toDate,
          now,
          settings,
          memo,
          pacing,
          budget,
          monthLocal,
        });
        series.push(...abandonedSeries(context, collector));
      } catch {
        context = null;
      }
    });
  });
  notes.push(...costNotes, ...collectorNotes);
  for (const [org, count] of unfinished) notes.push(budgetNote(org, count));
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
