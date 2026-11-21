import { createHash } from "node:crypto";
import { isExpiredCredential, VercelApiError } from "./client.js";
import { buildDurationSeconds, deploymentsApiVersion, fetchDeployments, fetchProject } from "./vercel.js";
import { average, describeError, errorClass, isPartialWindow, monthWindows, parseRange, pathSegment, percentile, round } from "./util.js";
import { AnyObject, parseBody, PlanName } from "./schemas.js";
import { collectWebAnalyticsSeries, probeWebAnalytics, unknownWebAnalyticsSeries, webAnalyticsNote, windowMonthsFor, windowStartDay } from "./analytics.js";
import { collectBillingSeries, probeBilling } from "./billing.js";
import { collectDomainSeries, probeCertificates, probeDomains } from "./domains.js";
import { collectObservabilitySeries, probeObservability, resolveOwnerId } from "./observability.js";

export const CONTRACT_VERSION = 1;
export const MAX_ERROR_CODES = 20;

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
  const parsed = PlanName.safeParse(typeof value === "string" ? value.toLowerCase() : value);
  return parsed.success ? parsed.data : null;
}

async function checkAccount(client, config) {
  if (config.teamId !== null) {
    const team = parseBody(AnyObject, await client.get(`/v2/teams/${pathSegment(config.teamId)}`), "account");
    return { mode: "team", plan: planOf(team?.billing?.plan) };
  }
  const result = parseBody(AnyObject, await client.get("/v2/user"), "account");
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
      facts[`${prefix}.deploymentsError`] = describeError(error, "deployments", secrets);
      problems.push(`${entry.key}/${entry.project}: deployments query failed: ${describeError(error, "deployments", secrets)}`);
    }
  } catch (error) {
    facts[`${prefix}.reachable`] = false;
    facts[`${prefix}.error`] = describeError(error, "project", secrets);
    problems.push(`${entry.key}/${entry.project}: project not reachable: ${describeError(error, "project", secrets)}`);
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
    const message = describeError(error, "account", secrets);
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
const NO_FLAGS = { partialDeployments: false };

function dimensionsOf(entry, extra = {}) {
  return { project: entry.project, vercelProject: entry.key, ...extra };
}

function makeSeries(entry, metric, unit, points, field, extra, forcePartial = () => false) {
  return {
    metric,
    unit,
    dimensions: dimensionsOf(entry, extra),
    points: points.map((point) => {
      const value = field(point);
      if (value === null) return { from: point.from, to: point.to, value, completeness: "unknown" };
      return { from: point.from, to: point.to, value, completeness: forcePartial(point) ? "partial" : point.completeness };
    }),
  };
}

function buildSeries(entry, points) {
  const value = (name) => (point) => point.values[name];
  const series = [
    makeSeries(entry, "deployments", "deployments", points, value("deployments"), undefined, (point) => point.flags.partialDeployments),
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
  return { deployments: 0, failed: 0, production: 0, oom: 0, durations: [], codes: new Map(), unknownState: 0, unknownTarget: 0, invalidTiming: 0 };
}

function countPoints(windows, deployments, truncated, today) {
  const coverageStart = deployments.reduce((min, item) => Math.min(min, item.createdMs), Infinity);
  const stats = new Map();
  for (const item of deployments) {
    const key = item.createdAt.slice(0, 7);
    const entry = stats.get(key) ?? emptyStats();
    entry.deployments += 1;
    if (!item.targetKnown) entry.unknownTarget += 1;
    else if (item.target === "production") entry.production += 1;
    if (item.oom) entry.oom += 1;
    if (!item.stateKnown) entry.unknownState += 1;
    if (item.stateKnown && item.state === FAILED_STATE) {
      entry.failed += 1;
      if (item.errorCode !== null) entry.codes.set(item.errorCode, (entry.codes.get(item.errorCode) ?? 0) + 1);
    }
    if (item.timingInvalid) entry.invalidTiming += 1;
    const duration = buildDurationSeconds(item);
    if (duration !== null) entry.durations.push(duration);
    stats.set(key, entry);
  }
  return windows.map((window) => {
    const base = { from: window.from, to: window.to };
    const windowStart = Date.parse(`${window.from}T00:00:00.000Z`);
    const windowEnd = Date.parse(`${window.to}T23:59:59.999Z`);
    if (window.from > today || (truncated && coverageStart > windowEnd)) {
      return { ...base, values: UNKNOWN_VALUES, codes: null, flags: NO_FLAGS, completeness: "unknown" };
    }
    const entry = stats.get(window.key) ?? emptyStats();
    const partial = isPartialWindow(window, today) || (truncated && coverageStart > windowStart);
    const stateUnknown = entry.unknownState > 0;
    const durationsUnknown = stateUnknown || entry.invalidTiming > 0;
    const avg = durationsUnknown ? null : average(entry.durations);
    const p95 = durationsUnknown ? null : percentile(entry.durations, 0.95);
    return {
      ...base,
      values: {
        deployments: entry.deployments,
        failed: stateUnknown ? null : entry.failed,
        production: entry.unknownTarget > 0 ? null : entry.production,
        oom: entry.oom,
        avg: avg === null ? null : round(avg),
        p95: p95 === null ? null : round(p95),
      },
      codes: stateUnknown ? null : entry.codes,
      flags: { partialDeployments: stateUnknown || entry.unknownTarget > 0 },
      completeness: partial ? "partial" : "complete",
    };
  });
}

function unknownPoints(windows) {
  return windows.map((window) => ({ from: window.from, to: window.to, values: UNKNOWN_VALUES, codes: null, flags: NO_FLAGS, completeness: "unknown" }));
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
    const unrecognized = (predicate) => inRange.filter(predicate).length;
    const unknownState = unrecognized((item) => !item.stateKnown);
    const unknownTarget = unrecognized((item) => !item.targetKnown);
    const invalidTiming = unrecognized((item) => item.timingInvalid);
    if (unknownState > 0) notes.push(`${label}: ${unknownState} deployments with an unrecognized state, failed counts, error codes and build durations are unknown for their months`);
    if (unknownTarget > 0) notes.push(`${label}: ${unknownTarget} deployments with an unrecognized target, production counts are unknown for their months`);
    if (invalidTiming > 0) notes.push(`${label}: ${invalidTiming} deployments with unreadable build timestamps, build durations are unknown for their months`);
    return { series: buildSeries(entry, countPoints(windows, inRange, result.truncated, today)), info };
  } catch (error) {
    notes.push(`${label}: deployments query failed: ${describeError(error, "deployments", secrets)}`);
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

export function finalizeSeries(series) {
  return series.map((item) => ({
    ...item,
    points: item.points.map((point) =>
      typeof point.value === "number" && Number.isFinite(point.value)
        ? point
        : { from: point.from, to: point.to, value: null, completeness: "unknown" }
    ),
  }));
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
  const finalSeries = finalizeSeries(series);
  finalSeries.sort((a, b) => {
    const keyA = seriesKey(a);
    const keyB = seriesKey(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  const period = { from: `${range.from}T00:00:00.000Z`, to: `${range.to}T23:59:59.000Z` };
  const revision = createHash("sha256").update(JSON.stringify({ period, series: finalSeries })).digest("hex");
  return {
    contractVersion: CONTRACT_VERSION,
    revision,
    period,
    generatedAt: now.toISOString(),
    series: finalSeries,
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
    facts["account.error"] = describeError(error, "account", secrets);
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
