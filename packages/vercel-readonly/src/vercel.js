import { pathSegment } from "./util.js";

export const PAGE_SIZE = 100;
export const MAX_PAGES = 50;
const FALLBACK_STATUSES = new Set([400, 404, 410]);
const apiVersions = new WeakMap();
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

export function deploymentsApiVersion(client) {
  return apiVersions.get(client) ?? null;
}

async function listDeploymentsPage(client, params) {
  const known = apiVersions.get(client);
  if (known === "v6") return client.get("/v6/deployments", params);
  try {
    const page = await client.get("/v7/deployments", params);
    apiVersions.set(client, "v7");
    return page;
  } catch (error) {
    if (known === "v7" || !FALLBACK_STATUSES.has(error?.status)) throw error;
  }
  const page = await client.get("/v6/deployments", params);
  apiVersions.set(client, "v6");
  return page;
}

function isoOf(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export async function fetchProject(client, key) {
  const project = await client.get(`/v9/projects/${pathSegment(key)}`);
  return {
    id: project?.id ?? null,
    name: project?.name ?? null,
    framework: project?.framework ?? null,
    createdAt: isoOf(project?.createdAt),
    updatedAt: isoOf(project?.updatedAt),
  };
}

function normalizeDeployment(item) {
  const created = Number.isFinite(item.createdAt) ? item.createdAt : item.created;
  return {
    id: item.uid ?? item.id ?? null,
    name: item.name ?? null,
    url: item.url ?? null,
    state: item.state ?? item.readyState ?? null,
    target: item.target ?? null,
    createdMs: Number.isFinite(created) ? created : null,
    createdAt: isoOf(created),
    buildingMs: Number.isFinite(item.buildingAt) ? item.buildingAt : null,
    readyMs: Number.isFinite(item.ready) ? item.ready : null,
    errorCode: typeof item.errorCode === "string" && ERROR_CODE_PATTERN.test(item.errorCode) ? item.errorCode : null,
    oom: typeof item.oomReport === "string" && item.oomReport !== "",
  };
}

export async function fetchDeployments(client, projectId, { limit = PAGE_SIZE * MAX_PAGES, since = null, until = null, state = null, maxPages = MAX_PAGES } = {}) {
  const deployments = [];
  let cursor = until;
  let hasMore = true;
  let truncated = false;
  let pages = 0;
  let skipped = 0;
  const seen = new Set();
  while (hasMore && deployments.length < limit && pages < maxPages) {
    const page = await listDeploymentsPage(client, {
      projectId,
      limit: Math.min(PAGE_SIZE, limit - deployments.length),
      since,
      state,
      until: cursor,
    });
    pages += 1;
    const items = page?.deployments ?? [];
    for (const item of items) {
      const deployment = normalizeDeployment(item);
      if (deployment.id !== null && seen.has(deployment.id)) continue;
      if (deployment.id !== null) seen.add(deployment.id);
      if (deployment.createdMs === null) skipped += 1;
      else deployments.push(deployment);
    }
    const next = page?.pagination?.next;
    hasMore = next !== undefined && next !== null;
    if (hasMore && (next === cursor || items.length === 0)) {
      truncated = true;
      hasMore = false;
    }
    cursor = next;
  }
  if (hasMore || deployments.length > limit) truncated = true;
  return { deployments: deployments.slice(0, limit), truncated, pages, skipped };
}

export function publicDeployment(deployment) {
  return {
    id: deployment.id,
    url: deployment.url,
    state: deployment.state,
    target: deployment.target,
    createdAt: deployment.createdAt,
  };
}

export function buildDurationSeconds(deployment) {
  if (deployment.state !== "READY" || deployment.buildingMs === null || deployment.readyMs === null) return null;
  const ms = deployment.readyMs - deployment.buildingMs;
  return ms >= 0 ? ms / 1000 : null;
}

export function failedDeployment(deployment) {
  return {
    id: deployment.id,
    url: deployment.url,
    target: deployment.target,
    createdAt: deployment.createdAt,
    errorCode: deployment.errorCode,
    outOfMemory: deployment.oom,
    buildDurationSeconds: buildDurationSeconds(deployment),
  };
}
