import { pathSegment } from "./util.js";

export const PAGE_SIZE = 100;
export const MAX_PAGES = 50;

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
  };
}

export async function fetchDeployments(client, projectId, { limit = PAGE_SIZE * MAX_PAGES, since = null, until = null, maxPages = MAX_PAGES } = {}) {
  const deployments = [];
  let cursor = until;
  let hasMore = true;
  let truncated = false;
  let pages = 0;
  let skipped = 0;
  const seen = new Set();
  while (hasMore && deployments.length < limit && pages < maxPages) {
    const page = await client.get("/v6/deployments", {
      projectId,
      limit: Math.min(PAGE_SIZE, limit - deployments.length),
      since,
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
