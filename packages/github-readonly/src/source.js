import { createHash } from "node:crypto";
import { isAuthError } from "./client.js";
import { createCallScope, HEALTH_BUDGET_MS, MAX_CONCURRENCY, SNAPSHOT_BUDGET_MS } from "./deadline.js";
import {
  SEVERITIES,
  fetchActionsUsage,
  fetchCodeScanningOpen,
  fetchDependabotOpen,
  fetchRepo,
  probeAlerts,
  probeWorkflowRuns,
} from "./github.js";
import {
  activityByWindow,
  loadActivity,
  loadRunWindows,
  runCountCell,
  runWindowCompleteness,
  summarizeRuns,
} from "./metrics.js";
import { BUDGET_CLASS, dayEndMs, dayOf, dayStartMs, errorClass, isPartialWindow, monthWindows, parseRange } from "./util.js";

export const CONTRACT_VERSION = 1;
const EXPIRING_DAYS = 14;
const UNAVAILABLE_STATUSES = new Set([403, 404]);

function credentialFromExpiry(expiresAt, now) {
  if (expiresAt === null) return { state: "valid", expiresAt: null };
  const remainingMs = Date.parse(expiresAt) - now.getTime();
  if (remainingMs <= 0) return { state: "expired", expiresAt };
  if (remainingMs <= EXPIRING_DAYS * 86400000) return { state: "expiring", expiresAt };
  return { state: "valid", expiresAt };
}

async function attempt(task, permission) {
  try {
    return { ok: true, value: await task() };
  } catch (error) {
    return { ok: false, status: error?.status ?? null, error: errorClass(error, { permission }), raw: error };
  }
}

function isBudget(result) {
  return !result.ok && result.error === BUDGET_CLASS;
}

function budgetNote(scope, count) {
  return `${scope}: ${BUDGET_CLASS} (${count} not collected)`;
}

function availability(result) {
  if (isBudget(result)) return `skipped: ${BUDGET_CLASS}`;
  return result.ok ? "available" : `unavailable: ${result.error}`;
}

async function checkRepo(client, repo) {
  const prefix = `repo.${repo.key}`;
  const facts = {};
  const problems = [];
  const info = await attempt(() => fetchRepo(client, repo), "metadata");
  if (isBudget(info)) {
    facts[`${prefix}.reachable`] = null;
    facts[`${prefix}.error`] = info.error;
    problems.push(budgetNote(`${repo.key}/${repo.project}`, 4));
    return { facts, problems, latest: null };
  }
  if (!info.ok) {
    facts[`${prefix}.reachable`] = false;
    facts[`${prefix}.error`] = info.error;
    problems.push(`${repo.key}/${repo.project}: repository not reachable: ${info.error}`);
    return { facts, problems, latest: null };
  }
  facts[`${prefix}.reachable`] = true;
  facts[`${prefix}.defaultBranch`] = info.value.defaultBranch;
  facts[`${prefix}.visibility`] = info.value.visibility;
  facts[`${prefix}.archived`] = info.value.archived;
  facts[`${prefix}.pushedAt`] = info.value.pushedAt;
  const [actions, dependabot, codeScanning] = await Promise.all([
    attempt(() => probeWorkflowRuns(client, repo), "actions"),
    attempt(() => probeAlerts(client, repo, "dependabot"), "dependabot alerts"),
    attempt(() => probeAlerts(client, repo, "code-scanning"), "code scanning alerts"),
  ]);
  facts[`${prefix}.actions`] = availability(actions);
  facts[`${prefix}.dependabot`] = availability(dependabot);
  facts[`${prefix}.codeScanning`] = availability(codeScanning);
  if (!actions.ok && !isBudget(actions)) problems.push(`${repo.key}/${repo.project}: workflow runs unavailable: ${actions.error}`);
  const missed = [actions, dependabot, codeScanning].filter(isBudget).length;
  if (missed > 0) problems.push(budgetNote(`${repo.key}/${repo.project}`, missed));
  return { facts, problems, latest: info.value.pushedAt };
}

async function checkBilling(client, config, now, timeZone) {
  if (config.owner === null) return "disabled: GITHUB_OWNER not set";
  const day = dayOf(now.getTime(), timeZone);
  const result = await attempt(
    () => fetchActionsUsage(client, config.owner, { year: Number(day.slice(0, 4)), month: Number(day.slice(5, 7)) }),
    "plan"
  );
  return availability(result);
}

export async function collectSourceHealth({ client, config }, now = new Date(), options = {}) {
  const scope = createCallScope({ budgetMs: options.budgetMs ?? HEALTH_BUDGET_MS, concurrency: options.concurrency ?? MAX_CONCURRENCY });
  try {
    return await scope.run(() => healthWithin({ client, config }, now));
  } finally {
    scope.dispose();
  }
}

async function healthWithin({ client, config }, now) {
  client.startRun();
  const details = {
    repoCount: config.repos.length,
    timeZone: config.timeZone,
    "billing.actionsMinutes": "pending",
    "account.projectSet": config.accountProject !== null,
  };
  const problems = [];
  let credential = { state: "unknown", expiresAt: null };
  let accountOk = false;
  const account = await attempt(() => client.get("/user"), "metadata");
  if (account.ok) {
    accountOk = true;
    credential = credentialFromExpiry(client.tokenExpiresAt(), now);
    details["token.expiryKnown"] = client.tokenExpiresAt() !== null;
  } else {
    details["account.error"] = account.error;
    problems.push(`token verification failed: ${account.error}`);
    if (isAuthError(account.raw)) credential = { state: "expired", expiresAt: null };
  }
  details["account.ok"] = accountOk;
  let allReposOk = true;
  let latestDataAt = null;
  const skipReason = isBudget(account) ? BUDGET_CLASS : "token verification failed";
  const [checked, billing] = await Promise.all([
    Promise.all(config.repos.map((repo) => (accountOk ? checkRepo(client, repo) : null))),
    accountOk ? checkBilling(client, config, now, config.timeZone) : `skipped: ${skipReason}`,
  ]);
  config.repos.forEach((repo, index) => {
    const result = checked[index];
    if (result === null) {
      details[`repo.${repo.key}.reachable`] = isBudget(account) ? null : false;
      details[`repo.${repo.key}.error`] = `skipped: ${skipReason}`;
      allReposOk = false;
      return;
    }
    Object.assign(details, result.facts);
    problems.push(...result.problems);
    if (result.problems.length > 0) allReposOk = false;
    if (result.latest !== null && (latestDataAt === null || result.latest > latestDataAt)) latestDataAt = result.latest;
  });
  if (client.wasRateLimited()) problems.push("rate limit reached: some checks were skipped");
  details["billing.actionsMinutes"] = billing;
  const rate = client.rateLimit();
  details["rateLimit.remaining"] = rate?.remaining ?? null;
  details["rateLimit.limit"] = rate?.limit ?? null;
  return {
    contractVersion: CONTRACT_VERSION,
    ok: accountOk && allReposOk,
    checkedAt: now.toISOString(),
    credential,
    coverage: { from: null, to: null },
    latestDataAt,
    details,
    problems,
  };
}

function makeSeries(metric, unit, dimensions, points) {
  return { metric, unit, dimensions, points };
}

function unknownPoints(windows) {
  return windows.map((window) => ({ from: window.from, to: window.to, value: null, completeness: "unknown" }));
}

function windowPoint(window, cell) {
  return { from: window.from, to: window.to, value: cell.value, completeness: cell.value === null ? "unknown" : cell.completeness };
}

function runSeries(repo, loaded, today) {
  const dims = { project: repo.project, repo: repo.key };
  const summaries = loaded.map((entry) => ({ entry, summary: summarizeRuns(entry.runs), completeness: runWindowCompleteness(entry, today) }));
  const cell = (pick) => (item) => {
    const value = item.completeness === "unknown" ? null : pick(item.summary);
    return { value, completeness: item.completeness };
  };
  const build = (metric, unit, pick) =>
    makeSeries(metric, unit, dims, summaries.map((item) => windowPoint(item.entry.window, cell(pick)(item))));
  return [
    makeSeries("workflow_runs", "runs", dims, summaries.map((item) => windowPoint(item.entry.window, runCountCell(item.entry, item.summary, today)))),
    build("workflow_failures", "runs", (summary) => summary.failures),
    build("workflow_success_rate", "ratio", (summary) => summary.successRate),
    build("workflow_duration_median_s", "seconds", (summary) => summary.medianDurationSeconds),
  ];
}

function activitySeries(repo, activity, windows, today, timeZone) {
  const dims = { project: repo.project, repo: repo.key };
  const rows = activityByWindow(activity, windows, { today, timeZone });
  const build = (metric, unit, field) => makeSeries(metric, unit, dims, rows.map((row) => windowPoint(row.window, row[field])));
  return [
    build("commits_default_branch", "commits", "commits"),
    build("prs_merged", "pull_requests", "prsMerged"),
    build("issues_opened", "issues", "issuesOpened"),
    build("issues_closed", "issues", "issuesClosed"),
  ];
}

function todayPoints(range, windows, today, value) {
  if (today < range.from || today > range.to) return unknownPoints(windows);
  return [{ from: today, to: today, value, completeness: "partial" }];
}

function alertSeries(metric, repo, range, windows, today, result, buckets) {
  return buckets.map((severity) => {
    const points = result.ok ? todayPoints(range, windows, today, result.value.counts[severity]) : unknownPoints(windows);
    return makeSeries(metric, "alerts", { project: repo.project, repo: repo.key, severity }, points);
  });
}

function fetchAlerts(client, repo) {
  return Promise.all([
    attempt(() => fetchDependabotOpen(client, repo), "dependabot alerts"),
    attempt(() => fetchCodeScanningOpen(client, repo), "code scanning alerts"),
  ]).then(([dependabot, scanning]) => ({ dependabot, scanning }));
}

function alertsFor(repo, range, windows, today, notes, { dependabot, scanning }) {
  const series = [];
  if (!dependabot.ok) {
    if (!isBudget(dependabot)) notes.push(`${repo.key}: dependabot alerts unavailable: ${dependabot.error}`);
  } else if (dependabot.value.truncated) {
    notes.push(`${repo.key}: dependabot alert list truncated, counts are partial`);
  }
  const dependabotBuckets = dependabot.ok && dependabot.value.counts.unknown > 0 ? [...SEVERITIES, "unknown"] : SEVERITIES;
  series.push(...alertSeries("dependabot_open", repo, range, windows, today, dependabot, dependabotBuckets));
  if (!scanning.ok) {
    if (!isBudget(scanning)) notes.push(`${repo.key}: code scanning unavailable: ${scanning.error}`);
    if (!UNAVAILABLE_STATUSES.has(scanning.status)) {
      series.push(...alertSeries("code_scanning_open", repo, range, windows, today, scanning, [...SEVERITIES, "other"]));
    }
  } else {
    if (scanning.value.truncated) notes.push(`${repo.key}: code scanning alert list truncated, counts are partial`);
    series.push(...alertSeries("code_scanning_open", repo, range, windows, today, scanning, [...SEVERITIES, "other"]));
  }
  return series;
}

function addRunNotes(repo, loaded, notes) {
  for (const entry of loaded) {
    if (entry.state === "error" && entry.error !== BUDGET_CLASS) notes.push(`${repo.key}: workflow runs ${entry.window.key} unavailable: ${entry.error}`);
    if (entry.truncated) notes.push(`${repo.key}: workflow runs ${entry.window.key} exceed the API result limit, the run count uses the API total and failures, success rate and duration are sampled (partial)`);
  }
}

function addActivityNotes(repo, activity, notes) {
  for (const [name, loaded] of Object.entries(activity)) {
    if (loaded.error !== null && loaded.error !== BUDGET_CLASS) notes.push(`${repo.key}: ${name} unavailable: ${loaded.error}`);
    if (loaded.truncated) notes.push(`${repo.key}: ${name} list truncated, older months are partial or unknown`);
    if (loaded.skipped > 0) notes.push(`${repo.key}: ${loaded.skipped} ${name} without a timestamp were ignored`);
  }
}

function actionsMinutesPlan(windows, today) {
  return windows.map((window) => {
    const exact = window.from === window.monthStart && (window.to === window.monthEnd || window.to >= today);
    return { window, exact, skip: window.from > today || !exact };
  });
}

async function fetchActionsMinutes(client, config, plan) {
  const fetchable = plan.filter((item) => !item.skip);
  if (fetchable.length === 0) return [];
  const fetchOne = ({ window }) =>
    attempt(
      () => fetchActionsUsage(client, config.owner, { year: Number(window.key.slice(0, 4)), month: Number(window.key.slice(5, 7)) }),
      "plan"
    );
  const first = await fetchOne(fetchable[0]);
  if (!first.ok && UNAVAILABLE_STATUSES.has(first.status)) return [first];
  return [first, ...(await Promise.all(fetchable.slice(1).map(fetchOne)))];
}

async function actionsMinutesSeries(client, config, windows, today, notes) {
  if (config.owner === null) return [];
  if (config.accountProject === null) {
    notes.push("actions_minutes disabled: GITHUB_ACCOUNT_PROJECT is not set");
    return [];
  }
  const plan = actionsMinutesPlan(windows, today);
  const results = await fetchActionsMinutes(client, config, plan);
  const points = [];
  let missed = 0;
  let cursor = 0;
  for (const { window, skip } of plan) {
    const base = { from: window.from, to: window.to };
    if (skip) {
      points.push({ ...base, value: null, completeness: "unknown" });
      continue;
    }
    const result = results[cursor];
    cursor += 1;
    if (result.ok) {
      points.push({ ...base, value: result.value.minutes, completeness: isPartialWindow(window, today) ? "partial" : "complete" });
      continue;
    }
    if (UNAVAILABLE_STATUSES.has(result.status)) {
      notes.push(`actions_minutes unavailable: ${result.error}`);
      return [];
    }
    if (isBudget(result)) missed += 1;
    else notes.push(`actions_minutes ${window.key} unavailable: ${result.error}`);
    points.push({ ...base, value: null, completeness: "unknown" });
  }
  if (plan.some((item) => item.skip && item.window.from <= today && !item.exact)) {
    notes.push("actions_minutes: months cut by from/to are unknown because the billing report is monthly");
  }
  if (missed > 0) notes.push(budgetNote("actions_minutes", missed));
  return [makeSeries("actions_minutes", "minutes", { project: config.accountProject, owner: config.owner }, points)];
}

function seriesKey(series) {
  const dims = series.dimensions;
  return `${dims.project}|${dims.repo ?? ""}|${series.metric}|${dims.severity ?? ""}`;
}

async function collectRepoSeries(client, repo, { range, windows, today, timeZone }) {
  const [loadedRuns, activity, alerts] = await Promise.all([
    loadRunWindows(client, repo, windows, { today, timeZone }),
    loadActivity(client, repo, range, { today, timeZone }),
    fetchAlerts(client, repo),
  ]);
  const notes = [];
  addRunNotes(repo, loadedRuns, notes);
  addActivityNotes(repo, activity, notes);
  const series = [
    ...runSeries(repo, loadedRuns, today),
    ...activitySeries(repo, activity, windows, today, timeZone),
    ...alertsFor(repo, range, windows, today, notes, alerts),
  ];
  const missed =
    loadedRuns.filter((entry) => entry.error === BUDGET_CLASS).length +
    Object.values(activity).filter((loaded) => loaded.error === BUDGET_CLASS).length +
    [alerts.dependabot, alerts.scanning].filter(isBudget).length;
  if (missed > 0) notes.push(budgetNote(repo.key, missed));
  return { series, notes };
}

export async function collectSourceSnapshot({ client, config }, { from, to }, now = new Date(), options = {}) {
  const range = parseRange(from, to);
  const scope = createCallScope({ budgetMs: options.budgetMs ?? SNAPSHOT_BUDGET_MS, concurrency: options.concurrency ?? MAX_CONCURRENCY });
  try {
    return await scope.run(() => snapshotWithin({ client, config }, range, now));
  } finally {
    scope.dispose();
  }
}

async function snapshotWithin({ client, config }, range, now) {
  client.startRun();
  const windows = monthWindows(range.from, range.to);
  const timeZone = config.timeZone;
  const today = dayOf(now.getTime(), timeZone);
  const accountNotes = [];
  const [repoParts, accountSeries] = await Promise.all([
    Promise.all(config.repos.map((repo) => collectRepoSeries(client, repo, { range, windows, today, timeZone }))),
    actionsMinutesSeries(client, config, windows, today, accountNotes),
  ]);
  const series = [...repoParts.flatMap((part) => part.series), ...accountSeries];
  const notes = [...repoParts.flatMap((part) => part.notes), ...accountNotes];
  if (client.wasRateLimited()) {
    notes.push("rate limit reached: remaining requests were skipped and the affected values are unknown");
  }
  series.sort((a, b) => {
    const keyA = seriesKey(a);
    const keyB = seriesKey(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  const period = {
    from: new Date(dayStartMs(range.from, timeZone)).toISOString(),
    to: new Date(dayEndMs(range.to, timeZone)).toISOString(),
  };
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
