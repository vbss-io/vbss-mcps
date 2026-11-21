import { enumOrOther, hostnameOrNull, pathSegment, projectName, safeCode, safeId } from "./util.js";
import { AnyObject, DeploymentRow, DeploymentsPage, EpochMs, isValid, parseBody } from "./schemas.js";

export const PAGE_SIZE = 100;
export const MAX_PAGES = 50;
const FALLBACK_STATUSES = new Set([400, 404, 410]);
const apiVersions = new WeakMap();
export const DEPLOYMENT_STATES = new Set(["BLOCKED", "BUILDING", "CANCELED", "DELETED", "ERROR", "INITIALIZING", "QUEUED", "READY"]);
export const DEPLOYMENT_TARGETS = new Set(["production", "staging", "preview"]);
export const FRAMEWORKS = new Set([
  "angular",
  "astro",
  "blitzjs",
  "brunch",
  "create-react-app",
  "docusaurus",
  "docusaurus-2",
  "dojo",
  "eleventy",
  "ember",
  "express",
  "fastapi",
  "fasthtml",
  "flask",
  "gatsby",
  "gridsome",
  "hexo",
  "hono",
  "hugo",
  "hydrogen",
  "ionic-angular",
  "ionic-react",
  "jekyll",
  "middleman",
  "nextjs",
  "nitro",
  "nuxtjs",
  "parcel",
  "polymer",
  "preact",
  "react-router",
  "redwoodjs",
  "remix",
  "saber",
  "sanity",
  "sapper",
  "scully",
  "solidstart",
  "solidstart-1",
  "stencil",
  "storybook",
  "svelte",
  "sveltekit",
  "sveltekit-1",
  "tanstack-start",
  "umijs",
  "vite",
  "vitepress",
  "vue",
  "vuepress",
  "zola",
]);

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
  const project = parseBody(AnyObject, await client.get(`/v9/projects/${pathSegment(key)}`), "project");
  return {
    id: safeId(project?.id),
    name: projectName(project?.name),
    framework: enumOrOther(project?.framework, FRAMEWORKS),
    createdAt: isoOf(project?.createdAt),
    updatedAt: isoOf(project?.updatedAt),
  };
}

function knownState(value) {
  return typeof value === "string" && DEPLOYMENT_STATES.has(value);
}

function knownTarget(value) {
  return value === undefined || value === null || (typeof value === "string" && DEPLOYMENT_TARGETS.has(value));
}

function timingState(item) {
  const present = [item.buildingAt, item.ready].filter((value) => value !== undefined && value !== null);
  return { valid: present.every((value) => isValid(EpochMs, value)), values: present.length === 2 };
}

function normalizeDeployment(item) {
  const created = item.createdAt ?? item.created;
  const rawState = item.state ?? item.readyState;
  const timing = timingState(item);
  const timingUsable = timing.valid && timing.values;
  return {
    id: safeId(item.uid ?? item.id),
    url: hostnameOrNull(item.url),
    state: enumOrOther(rawState, DEPLOYMENT_STATES),
    target: enumOrOther(item.target, DEPLOYMENT_TARGETS),
    stateKnown: knownState(rawState),
    targetKnown: knownTarget(item.target),
    createdMs: created,
    createdAt: isoOf(created),
    buildingMs: timingUsable ? item.buildingAt : null,
    readyMs: timingUsable ? item.ready : null,
    timingInvalid: !timing.valid,
    errorCode: safeCode(item.errorCode),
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
    const page = parseBody(
      DeploymentsPage,
      await listDeploymentsPage(client, {
        projectId,
        limit: Math.min(PAGE_SIZE, limit - deployments.length),
        since,
        state,
        until: cursor,
      }),
      "deployments"
    );
    pages += 1;
    for (const item of page.deployments) {
      const parsed = DeploymentRow.safeParse(item);
      if (!parsed.success) {
        skipped += 1;
        continue;
      }
      const deployment = normalizeDeployment(parsed.data);
      if (deployment.id !== null && seen.has(deployment.id)) continue;
      if (deployment.id !== null) seen.add(deployment.id);
      deployments.push(deployment);
    }
    const next = page.pagination?.next;
    hasMore = next !== undefined && next !== null;
    if (hasMore && (next === cursor || page.deployments.length === 0)) {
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
