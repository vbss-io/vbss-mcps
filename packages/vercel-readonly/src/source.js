import { createHash } from "node:crypto";
import { isExpiredCredential, VercelApiError } from "./client.js";
import { buildDurationSeconds, deploymentsApiVersion, fetchDeployments, fetchProject } from "./vercel.js";
import { average, errorClass, isPartialWindow, messageOf, monthWindows, parseRange, pathSegment, percentile, round } from "./util.js";
import { collectWebAnalyticsSeries, probeWebAnalytics, unknownWebAnalyticsSeries, webAnalyticsNote, windowMonthsFor, windowStartDay } from "./analytics.js";
import { collectBillingSeries, probeBilling } from "./billing.js";
import { collectDomainSeries, probeCertificates, probeDomains } from "./domains.js";
import { collectObservabilitySeries, probeObservability, resolveOwnerId } from "./observability.js";

export const CONTRACT_VERSION = 1;
export const MAX_ERROR_CODES = 20;
const PLANS = new Set(["hobby", "pro", "enterprise"]);

const FAILED_STATE = "ERROR";
const EXPIRING_DAYS = 14;
const TOKEN_METADATA_PATH = "/v5/user/tokens/current";

function expiryOf(result) {
  const raw = result?.token?.expiresAt ?? result?.expiresAt;
  if (raw === undefined || raw === null) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function credentialFromExpiry(expiresAt, now) {
  if (expiresAt === null) return { state: "valid", expiresAt: null };
  const remainingMs = Date.parse(expiresAt) - now.getTime();
  if (remainingMs <= 0) return { state: "expired", expiresAt };
  if (remainingMs <= EXPIRING_DAYS * 86400000) return { state: "expiring", expiresAt };
  return { state: "valid", expiresAt };
}

async function lookupCredential(client, now) {
  try {
    const expiresAt = expiryOf(await client.get(TOKEN_METADATA_PATH, undefined, { team: false }));
    return { credential: credentialFromExpiry(expiresAt, now), expiryKnown: expiresAt !== null };
  } catch {
    return { credential: { state: "valid", expiresAt: null }, expiryKnown: false };
  }
}

function shapeError(resource) {
  return new VercelApiError(`unrecognized response shape (${resource})`, { status: 200 });
}

function planOf(value) {
  const plan = typeof value === "string" ? value.toLowerCase() : null;
  return PLANS.has(plan) ? plan : null;
}

async function checkAccount(client, config) {
  if (config.teamId !== null) {
    const team = await client.get(`/v2/teams/${pathSegment(config.teamId)}`);
    return { mode: "team", plan: planOf(team?.billing?.plan) };
  }
  const result = await client.get("/v2/user");
  return { mode: "user", plan: planOf(result?.user?.billing?.plan) };
}

async function checkProject(client, entry, secrets) {
  const prefix = `project.${entry.key}`;
  const facts = {};
  const problems = [];
  let latest = null;
  let projectId = null;
  try {
    const project = await fetchProject(client, entry.key);
    projectId = project.id ?? entry.key;
    facts[`${prefix}.reachable`] = true;
    facts[`${prefix}.name`] = project.name;
    facts[`${prefix}.framework`] = project.framework;
    try {
      const result = await fetchDeployments(client, project.id ?? entry.key, { limit: 1, maxPages: 1 });
      if (result.skipped > 0 && result.deployments.length === 0) throw shapeError("deployments");
      facts[`${prefix}.deploymentsOk`] = true;
      const newest = result.deployments[0];
      facts[`${prefix}.latestDeploymentAt`] = newest?.createdAt ?? null;
      facts[`${prefix}.latestDeploymentState`] = newest?.state ?? null;
      latest = newest?.createdAt ?? null;
    } catch (error) {
      facts[`${prefix}.deploymentsOk`] = false;
      facts[`${prefix}.deploymentsError`] = messageOf(error, secrets);
      problems.push(`${entry.key}/${entry.project}: deployments query failed: ${messageOf(error, secrets)}`);
    }
  } catch (error) {
    facts[`${prefix}.reachable`] = false;
    facts[`${prefix}.error`] = messageOf(error, secrets);
    problems.push(`${entry.key}/${entry.project}: project not reachable: ${messageOf(error, secrets)}`);
  }
  return { facts, problems, latest, projectId };
}

function status(result) {
  return result.available ? "available" : `unavailable: ${result.reason}`;
}

export async function probeFeatures({ client, config, accountOk, plan, projectId, now }) {
  const facts = {};
  const features = config.features;
  const names = ["web-analytics", "billing", "domains", "observability"];
  for (const name of names) {
    if (!features.has(name)) facts[`capability.${name}`] = "disabled";
    else if (!accountOk || projectId === null) facts[`capability.${name}`] = "unknown: no reachable project";
  }
  const today = now.toISOString().slice(0, 10);
  const pending = (name) => features.has(name) && accountOk && projectId !== null;
  if (pending("web-analytics")) {
    facts["capability.web-analytics"] = status(await probeWebAnalytics(client, projectId));
    const info = windowMonthsFor({ override: config.webAnalyticsWindowMonths, plan });
    facts["webAnalytics.windowMonths"] = info.months;
    facts["webAnalytics.windowSource"] = info.source;
  }
  if (pending("billing")) facts["capability.billing"] = status(await probeBilling(client, today));
  if (pending("domains")) {
    facts["capability.domains"] = status(await probeDomains(client, projectId));
    facts["capability.certificates"] = status(await probeCertificates(client));
  }
  if (pending("observability")) {
    try {
      const ownerId = await resolveOwnerId(client, config);
      const probe = await probeObservability(client, { ownerId, projectId, today, now });
      facts["capability.observability"] = status(probe.core);
      facts["capability.speedInsights"] = status(probe.speed);
    } catch (error) {
      facts["capability.observability"] = `unavailable: ${errorClass(error, "account")}`;
    }
  }
  facts.webAnalytics = facts["capability.web-analytics"] ?? "disabled";
  return facts;
}

export async function collectSourceHealth({ client, config }, now = new Date()) {
  const secrets = [config.token];
  const details = {
    "account.mode": config.teamId === null ? "user" : "team",
    projectCount: config.projects.length,
  };
  const problems = [];
  let credential = { state: "unknown", expiresAt: null };
  let accountOk = false;
  let plan = null;
  try {
    const account = await checkAccount(client, config);
    plan = account.plan;
    details["account.plan"] = account.plan;
    const lookup = await lookupCredential(client, now);
    credential = lookup.credential;
    details["token.expiryKnown"] = lookup.expiryKnown;
    accountOk = true;
  } catch (error) {
    const message = messageOf(error, secrets);
    details["account.error"] = message;
    problems.push(`token verification failed: ${message}`);
    if (isExpiredCredential(error)) credential = { state: "expired", expiresAt: null };
  }
  details["account.ok"] = accountOk;
  let allProjectsOk = true;
  let latestDataAt = null;
  let probeProjectId = null;
  for (const entry of config.projects) {
    if (!accountOk) {
      details[`project.${entry.key}.reachable`] = false;
      details[`project.${entry.key}.error`] = "skipped: token verification failed";
      allProjectsOk = false;
      continue;
    }
    const result = await checkProject(client, entry, secrets);
    Object.assign(details, result.facts);
    problems.push(...result.problems);
    if (result.problems.length > 0) allProjectsOk = false;
    if (probeProjectId === null) probeProjectId = result.projectId;
    if (result.latest !== null && (latestDataAt === null || result.latest > latestDataAt)) {
      latestDataAt = result.latest;
    }
  }
  details.deploymentsApi = deploymentsApiVersion(client);
  Object.assign(details, await probeFeatures({ client, config, accountOk, plan, projectId: probeProjectId, now }));
  return {
    contractVersion: CONTRACT_VERSION,
    ok: accountOk && allProjectsOk,
    checkedAt: now.toISOString(),
    credential,
    coverage: { from: null, to: null },
    latestDataAt,
    details,
    problems,
  };
}

const UNKNOWN_VALUES = { deployments: null, failed: null, production: null, oom: null, avg: null, p95: null };

function dimensionsOf(entry, extra = {}) {
  return { project: entry.project, vercelProject: entry.key, ...extra };
}

function makeSeries(entry, metric, unit, points, field, extra) {
  return {
    metric,
    unit,
    dimensions: dimensionsOf(entry, extra),
    points: points.map((point) => {
      const value = field(point);
      return { from: point.from, to: point.to, value, completeness: value === null ? "unknown" : point.completeness };
    }),
  };
}

function buildSeries(entry, points) {
  const value = (name) => (point) => point.values[name];
  const series = [
    makeSeries(entry, "deployments", "deployments", points, value("deployments")),
    makeSeries(entry, "failed_deployments", "deployments", points, value("failed")),
    makeSeries(entry, "production_deployments", "deployments", points, value("production")),
    makeSeries(entry, "oom_deployments", "deployments", points, value("oom")),
    makeSeries(entry, "build_duration_avg_s", "seconds", points, value("avg")),
    makeSeries(entry, "build_duration_p95_s", "seconds", points, value("p95")),
  ];
  const codes = new Map();
  for (const point of points) {
    for (const [code, count] of point.codes ?? []) codes.set(code, (codes.get(code) ?? 0) + count);
  }
  const top = [...codes.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, MAX_ERROR_CODES)
    .map(([code]) => code);
  for (const code of top) {
    series.push(
      makeSeries(entry, "failed_by_error_code", "deployments", points, (point) => (point.codes === null ? null : (point.codes.get(code) ?? 0)), { errorCode: code })
    );
  }
  return series;
}

function emptyStats() {
  return { deployments: 0, failed: 0, production: 0, oom: 0, durations: [], codes: new Map() };
}

function countPoints(windows, deployments, truncated, today) {
  const coverageStart = deployments.reduce((min, item) => Math.min(min, item.createdMs), Infinity);
  const stats = new Map();
  for (const item of deployments) {
    const key = item.createdAt.slice(0, 7);
    const entry = stats.get(key) ?? emptyStats();
    entry.deployments += 1;
    if (item.target === "production") entry.production += 1;
    if (item.oom) entry.oom += 1;
    if (item.state === FAILED_STATE) {
      entry.failed += 1;
      if (item.errorCode !== null) entry.codes.set(item.errorCode, (entry.codes.get(item.errorCode) ?? 0) + 1);
    }
    const duration = buildDurationSeconds(item);
    if (duration !== null) entry.durations.push(duration);
    stats.set(key, entry);
  }
  return windows.map((window) => {
    const base = { from: window.from, to: window.to };
    const windowStart = Date.parse(`${window.from}T00:00:00.000Z`);
    const windowEnd = Date.parse(`${window.to}T23:59:59.999Z`);
    if (window.from > today || (truncated && coverageStart > windowEnd)) {
      return { ...base, values: UNKNOWN_VALUES, codes: null, completeness: "unknown" };
    }
    const entry = stats.get(window.key) ?? emptyStats();
    const partial = isPartialWindow(window, today) || (truncated && coverageStart > windowStart);
    const avg = average(entry.durations);
    const p95 = percentile(entry.durations, 0.95);
    return {
      ...base,
      values: {
        deployments: entry.deployments,
        failed: entry.failed,
        production: entry.production,
        oom: entry.oom,
        avg: avg === null ? null : round(avg),
        p95: p95 === null ? null : round(p95),
      },
      codes: entry.codes,
      completeness: partial ? "partial" : "complete",
    };
  });
}

function unknownPoints(windows) {
  return windows.map((window) => ({ from: window.from, to: window.to, values: UNKNOWN_VALUES, codes: null, completeness: "unknown" }));
}

async function projectSeries(client, entry, range, windows, today, notes, secrets) {
  const label = `${entry.key}/${entry.project}`;
  let info = null;
  try {
    const project = await fetchProject(client, entry.key);
    info = { entry, id: project.id ?? entry.key, name: project.name };
    const result = await fetchDeployments(client, project.id ?? entry.key, {
      since: Date.parse(`${range.from}T00:00:00.000Z`),
      until: Date.parse(`${range.to}T23:59:59.999Z`),
    });
    if (result.truncated) {
      notes.push(`${label}: deployment list truncated after ${result.pages} pages, older months are partial or unknown`);
    }
    if (result.skipped > 0) {
      if (result.deployments.length === 0) throw shapeError("deployments");
      notes.push(`${label}: ${result.skipped} deployments without a readable creation time, every month is unknown`);
      return { series: buildSeries(entry, unknownPoints(windows)), info };
    }
    const inRange = result.deployments.filter(
      (item) => item.createdAt.slice(0, 10) >= range.from && item.createdAt.slice(0, 10) <= range.to
    );
    return { series: buildSeries(entry, countPoints(windows, inRange, result.truncated, today)), info };
  } catch (error) {
    notes.push(`${label}: deployments query failed: ${messageOf(error, secrets)}`);
    return { series: buildSeries(entry, unknownPoints(windows)), info };
  }
}

function seriesKey(series) {
  const extra = Object.entries(series.dimensions)
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
  return `${series.dimensions.project}|${series.dimensions.vercelProject}|${series.metric}\u0000${extra}`;
}

export async function accountPlan(client, config) {
  try {
    return (await checkAccount(client, config)).plan;
  } catch {
    return null;
  }
}

export async function collectSourceSnapshot({ client, config }, { from, to }, now = new Date()) {
  const range = parseRange(from, to);
  const windows = monthWindows(range.from, range.to);
  const today = now.toISOString().slice(0, 10);
  const secrets = [config.token];
  const features = config.features;
  const series = [];
  const notes = [];
  const resolved = [];
  const unresolved = [];
  let analytics = null;
  if (features.has("web-analytics")) {
    const plan = config.webAnalyticsWindowMonths === null ? await accountPlan(client, config) : null;
    analytics = windowMonthsFor({ override: config.webAnalyticsWindowMonths, plan });
  }
  const windowStart = analytics === null ? null : windowStartDay(today, analytics.months);
  for (const entry of config.projects) {
    const result = await projectSeries(client, entry, range, windows, today, notes, secrets);
    series.push(...result.series);
    if (result.info === null) {
      unresolved.push(entry);
      if (analytics !== null) series.push(...unknownWebAnalyticsSeries(entry, range, windows));
      continue;
    }
    resolved.push(result.info);
    if (analytics !== null) {
      series.push(
        ...(await collectWebAnalyticsSeries({ client, entry, projectId: result.info.id, range, windows, today, windowStart, notes }))
      );
    }
  }
  if (analytics !== null && series.some((item) => item.metric === "page_views")) notes.push(webAnalyticsNote(windowStart, analytics));
  if (features.has("billing")) series.push(...(await collectBillingSeries({ client, resolved, unresolved, range, windows, today, notes })));
  if (features.has("domains")) {
    if (range.from <= today && range.to >= today) {
      series.push(...(await collectDomainSeries({ client, resolved, unresolved, today, now, notes })));
    } else {
      notes.push("domains: point-in-time gauges are only produced when the range includes today");
    }
  }
  if (features.has("observability")) {
    series.push(...(await collectObservabilitySeries({ client, config, resolved, unresolved, range, today, notes, now })));
  }
  series.sort((a, b) => {
    const keyA = seriesKey(a);
    const keyB = seriesKey(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  const period = { from: `${range.from}T00:00:00.000Z`, to: `${range.to}T23:59:59.000Z` };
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

export async function collectCapabilities({ client, config }, now = new Date()) {
  const secrets = [config.token];
  const facts = { "account.mode": config.teamId === null ? "user" : "team" };
  let plan = null;
  let accountOk = false;
  try {
    plan = (await checkAccount(client, config)).plan;
    accountOk = true;
  } catch (error) {
    facts["account.error"] = messageOf(error, secrets);
  }
  facts["account.plan"] = plan;
  let projectId = null;
  for (const entry of config.projects) {
    if (!accountOk || projectId !== null) break;
    try {
      projectId = (await fetchProject(client, entry.key)).id ?? entry.key;
    } catch {
      projectId = null;
    }
  }
  if (projectId !== null) {
    try {
      await fetchDeployments(client, projectId, { limit: 1, maxPages: 1 });
    } catch (error) {
      facts.deploymentsError = errorClass(error, "deployments");
    }
  }
  Object.assign(facts, await probeFeatures({ client, config, accountOk, plan, projectId, now }));
  facts.deploymentsApi = deploymentsApiVersion(client);
  return { contractVersion: CONTRACT_VERSION, checkedAt: now.toISOString(), capabilities: facts };
}
