import { createHash } from "node:crypto";
import { isExpiredCredential } from "./client.js";
import { fetchDeployments, fetchProject } from "./vercel.js";
import { isPartialWindow, messageOf, monthWindows, parseRange, pathSegment } from "./util.js";

export const CONTRACT_VERSION = 1;
export const WEB_ANALYTICS_NOTE = "web analytics not available via API: Vercel documents no REST endpoint for Web Analytics data, so no usage series is produced";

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

async function checkAccount(client, config) {
  if (config.teamId !== null) {
    const team = await client.get(`/v2/teams/${pathSegment(config.teamId)}`);
    return { mode: "team", name: team?.slug ?? team?.name ?? null };
  }
  const result = await client.get("/v2/user");
  return { mode: "user", name: result?.user?.username ?? null };
}

async function checkProject(client, entry, secrets) {
  const prefix = `project.${entry.key}`;
  const facts = {};
  const problems = [];
  let latest = null;
  try {
    const project = await fetchProject(client, entry.key);
    facts[`${prefix}.reachable`] = true;
    facts[`${prefix}.name`] = project.name;
    facts[`${prefix}.framework`] = project.framework;
    try {
      const result = await fetchDeployments(client, project.id ?? entry.key, { limit: 1, maxPages: 1 });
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
  return { facts, problems, latest };
}

export async function collectSourceHealth({ client, config }, now = new Date()) {
  const secrets = [config.token];
  const details = {
    "account.mode": config.teamId === null ? "user" : "team",
    projectCount: config.projects.length,
    webAnalytics: "not available via API",
  };
  const problems = [];
  let credential = { state: "unknown", expiresAt: null };
  let accountOk = false;
  try {
    const account = await checkAccount(client, config);
    details["account.name"] = account.name;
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
    if (result.latest !== null && (latestDataAt === null || result.latest > latestDataAt)) {
      latestDataAt = result.latest;
    }
  }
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

function buildSeries(entry, points) {
  const dimensions = { project: entry.project, vercelProject: entry.key };
  const make = (metric, field) => ({
    metric,
    unit: "deployments",
    dimensions,
    points: points.map((point) => ({ from: point.from, to: point.to, value: point[field], completeness: point.completeness })),
  });
  return [make("deployments", "deployments"), make("failed_deployments", "failed")];
}

function countPoints(windows, deployments, truncated, today) {
  const coverageStart = deployments.reduce((min, item) => Math.min(min, item.createdMs), Infinity);
  const counts = new Map();
  for (const item of deployments) {
    const key = item.createdAt.slice(0, 7);
    const entry = counts.get(key) ?? { deployments: 0, failed: 0 };
    entry.deployments += 1;
    if (item.state === FAILED_STATE) entry.failed += 1;
    counts.set(key, entry);
  }
  return windows.map((window) => {
    const base = { from: window.from, to: window.to };
    const windowStart = Date.parse(`${window.from}T00:00:00.000Z`);
    const windowEnd = Date.parse(`${window.to}T23:59:59.999Z`);
    if (truncated && coverageStart > windowEnd) {
      return { ...base, deployments: null, failed: null, completeness: "unknown" };
    }
    const entry = counts.get(window.key) ?? { deployments: 0, failed: 0 };
    const partial = isPartialWindow(window, today) || (truncated && coverageStart > windowStart);
    return { ...base, ...entry, completeness: partial ? "partial" : "complete" };
  });
}

async function projectSeries(client, entry, range, windows, today, notes, secrets) {
  const label = `${entry.key}/${entry.project}`;
  try {
    const project = await fetchProject(client, entry.key);
    const result = await fetchDeployments(client, project.id ?? entry.key, {
      since: Date.parse(`${range.from}T00:00:00.000Z`),
      until: Date.parse(`${range.to}T23:59:59.999Z`),
    });
    if (result.truncated) {
      notes.push(`${label}: deployment list truncated after ${result.pages} pages, older months are partial or unknown`);
    }
    if (result.skipped > 0) {
      notes.push(`${label}: ${result.skipped} deployments without a creation time were ignored`);
    }
    const inRange = result.deployments.filter(
      (item) => item.createdAt.slice(0, 10) >= range.from && item.createdAt.slice(0, 10) <= range.to
    );
    return buildSeries(entry, countPoints(windows, inRange, result.truncated, today));
  } catch (error) {
    notes.push(`${label}: deployments query failed: ${messageOf(error, secrets)}`);
    return buildSeries(
      entry,
      windows.map((window) => ({ from: window.from, to: window.to, deployments: null, failed: null, completeness: "unknown" }))
    );
  }
}

function seriesKey(series) {
  return `${series.dimensions.project}|${series.dimensions.vercelProject}|${series.metric}`;
}

export async function collectSourceSnapshot({ client, config }, { from, to }, now = new Date()) {
  const range = parseRange(from, to);
  const windows = monthWindows(range.from, range.to);
  const today = now.toISOString().slice(0, 10);
  const secrets = [config.token];
  const series = [];
  const notes = [];
  for (const entry of config.projects) {
    series.push(...(await projectSeries(client, entry, range, windows, today, notes, secrets)));
  }
  notes.push(WEB_ANALYTICS_NOTE);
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
