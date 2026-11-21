import { createHash } from "node:crypto";
import { isAuthError } from "./client.js";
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
import { dayEndMs, dayOf, dayStartMs, errorClass, isPartialWindow, monthWindows, parseRange } from "./util.js";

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

function availability(result) {
  return result.ok ? "available" : `unavailable: ${result.error}`;
}

async function checkRepo(client, repo) {
  const prefix = `repo.${repo.key}`;
  const facts = {};
  const problems = [];
  const info = await attempt(() => fetchRepo(client, repo), "metadata");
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
  const actions = await attempt(() => probeWorkflowRuns(client, repo), "actions");
  const dependabot = await attempt(() => probeAlerts(client, repo, "dependabot"), "dependabot alerts");
  const codeScanning = await attempt(() => probeAlerts(client, repo, "code-scanning"), "code scanning alerts");
  facts[`${prefix}.actions`] = availability(actions);
  facts[`${prefix}.dependabot`] = availability(dependabot);
  facts[`${prefix}.codeScanning`] = availability(codeScanning);
  if (!actions.ok) problems.push(`${repo.key}/${repo.project}: workflow runs unavailable: ${actions.error}`);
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

export async function collectSourceHealth({ client, config }, now = new Date()) {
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
  for (const repo of config.repos) {
    if (!accountOk) {
      details[`repo.${repo.key}.reachable`] = false;
      details[`repo.${repo.key}.error`] = "skipped: token verification failed";
      allReposOk = false;
      continue;
    }
    const result = await checkRepo(client, repo);
    Object.assign(details, result.facts);
    problems.push(...result.problems);
    if (result.problems.length > 0) allReposOk = false;
    if (result.latest !== null && (latestDataAt === null || result.latest > latestDataAt)) latestDataAt = result.latest;
  }
  if (client.wasRateLimited()) problems.push("rate limit reached: some checks were skipped");
  details["billing.actionsMinutes"] = accountOk ? await checkBilling(client, config, now, config.timeZone) : "skipped: token verification failed";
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

async function alertsFor(client, repo, range, windows, today, notes) {
  const series = [];
  const dependabot = await attempt(() => fetchDependabotOpen(client, repo), "dependabot alerts");
  if (!dependabot.ok) notes.push(`${repo.key}: dependabot alerts unavailable: ${dependabot.error}`);
  else if (dependabot.value.truncated) notes.push(`${repo.key}: dependabot alert list truncated, counts are partial`);
  const dependabotBuckets = dependabot.ok && dependabot.value.counts.unknown > 0 ? [...SEVERITIES, "unknown"] : SEVERITIES;
  series.push(...alertSeries("dependabot_open", repo, range, windows, today, dependabot, dependabotBuckets));
  const scanning = await attempt(() => fetchCodeScanningOpen(client, repo), "code scanning alerts");
  if (!scanning.ok) {
    notes.push(`${repo.key}: code scanning unavailable: ${scanning.error}`);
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
    if (entry.state === "error") notes.push(`${repo.key}: workflow runs ${entry.window.key} unavailable: ${entry.error}`);
    if (entry.truncated) notes.push(`${repo.key}: workflow runs ${entry.window.key} exceed the API result limit, the run count uses the API total and failures, success rate and duration are sampled (partial)`);
  }
}

function addActivityNotes(repo, activity, notes) {
  for (const [name, loaded] of Object.entries(activity)) {
    if (loaded.error !== null) notes.push(`${repo.key}: ${name} unavailable: ${loaded.error}`);
    if (loaded.truncated) notes.push(`${repo.key}: ${name} list truncated, older months are partial or unknown`);
    if (loaded.skipped > 0) notes.push(`${repo.key}: ${loaded.skipped} ${name} without a timestamp were ignored`);
  }
}

async function actionsMinutesSeries(client, config, windows, today, notes) {
  if (config.owner === null) return [];
  if (config.accountProject === null) {
    notes.push("actions_minutes disabled: GITHUB_ACCOUNT_PROJECT is not set");
    return [];
  }
  const points = [];
  let trimmed = false;
  for (const window of windows) {
    const base = { from: window.from, to: window.to };
    const exact = window.from === window.monthStart && (window.to === window.monthEnd || window.to >= today);
    if (window.from > today || !exact) {
      trimmed = trimmed || (window.from <= today && !exact);
      points.push({ ...base, value: null, completeness: "unknown" });
      continue;
    }
    const result = await attempt(
      () => fetchActionsUsage(client, config.owner, { year: Number(window.key.slice(0, 4)), month: Number(window.key.slice(5, 7)) }),
      "plan"
    );
    if (result.ok) {
      points.push({ ...base, value: result.value.minutes, completeness: isPartialWindow(window, today) ? "partial" : "complete" });
      continue;
    }
    if (UNAVAILABLE_STATUSES.has(result.status)) {
      notes.push(`actions_minutes unavailable: ${result.error}`);
      return [];
    }
    notes.push(`actions_minutes ${window.key} unavailable: ${result.error}`);
    points.push({ ...base, value: null, completeness: "unknown" });
  }
  if (trimmed) notes.push("actions_minutes: months cut by from/to are unknown because the billing report is monthly");
  return [makeSeries("actions_minutes", "minutes", { project: config.accountProject, owner: config.owner }, points)];
}

function seriesKey(series) {
  const dims = series.dimensions;
  return `${dims.project}|${dims.repo ?? ""}|${series.metric}|${dims.severity ?? ""}`;
}

export async function collectSourceSnapshot({ client, config }, { from, to }, now = new Date()) {
  const range = parseRange(from, to);
  client.startRun();
  const windows = monthWindows(range.from, range.to);
  const timeZone = config.timeZone;
  const today = dayOf(now.getTime(), timeZone);
  const series = [];
  const notes = [];
  for (const repo of config.repos) {
    const loadedRuns = await loadRunWindows(client, repo, windows, { today, timeZone });
    addRunNotes(repo, loadedRuns, notes);
    series.push(...runSeries(repo, loadedRuns, today));
    const activity = await loadActivity(client, repo, range, { today, timeZone });
    addActivityNotes(repo, activity, notes);
    series.push(...activitySeries(repo, activity, windows, today, timeZone));
    series.push(...(await alertsFor(client, repo, range, windows, today, notes)));
  }
  series.push(...(await actionsMinutesSeries(client, config, windows, today, notes)));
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
