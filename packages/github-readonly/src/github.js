import { GithubApiError } from "./client.js";
import { pathSegment } from "./util.js";

export const PER_PAGE = 100;
export const DEFAULT_MAX_PAGES = 30;
export const RUNS_MAX_PAGES = 10;
export const SEVERITIES = ["critical", "high", "medium", "low"];

function repoPath(repo) {
  return `/repos/${pathSegment(repo.owner)}/${pathSegment(repo.name)}`;
}

function shapeError() {
  return new GithubApiError("unexpected response shape", { kind: "shape" });
}

export async function fetchPages(client, path, query, { maxPages = DEFAULT_MAX_PAGES, pick = (body) => body, stop = null } = {}) {
  const items = [];
  const seen = new Set();
  let target = path;
  let params = { ...query, per_page: PER_PAGE };
  let pages = 0;
  let totalCount = null;
  for (;;) {
    const { data, next } = await client.get(target, params);
    const batch = pick(data);
    if (!Array.isArray(batch)) throw shapeError();
    pages += 1;
    if (typeof data?.total_count === "number") totalCount = data.total_count;
    items.push(...batch);
    if (stop !== null && batch.length > 0 && stop(batch)) return { items, truncated: false, pages, totalCount };
    if (next === null) return { items, truncated: false, pages, totalCount };
    if (seen.has(next) || pages >= maxPages) return { items, truncated: true, pages, totalCount };
    seen.add(next);
    target = next;
    params = undefined;
  }
}

export async function fetchRepo(client, repo) {
  const { data } = await client.get(repoPath(repo));
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw shapeError();
  return {
    fullName: typeof data.full_name === "string" ? data.full_name : repo.key,
    defaultBranch: data.default_branch ?? null,
    visibility: data.visibility ?? (typeof data.private === "boolean" ? (data.private ? "private" : "public") : null),
    archived: typeof data.archived === "boolean" ? data.archived : null,
    pushedAt: data.pushed_at ?? null,
  };
}

function toMs(value) {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

export function publicRun(run) {
  const startedMs = toMs(run?.run_started_at ?? run?.created_at);
  const updatedMs = toMs(run?.updated_at);
  const completed = run?.status === "completed";
  const durationMs = completed && startedMs !== null && updatedMs !== null && updatedMs >= startedMs ? updatedMs - startedMs : null;
  return {
    name: typeof run?.name === "string" && run.name !== "" ? run.name : "(unnamed)",
    outcome: run?.conclusion ?? run?.status ?? "unknown",
    durationMs,
  };
}

export async function fetchWorkflowRuns(client, repo, { createdFrom, createdTo }) {
  const result = await fetchPages(
    client,
    `${repoPath(repo)}/actions/runs`,
    { created: `${createdFrom}..${createdTo}` },
    { maxPages: RUNS_MAX_PAGES, pick: (body) => body?.workflow_runs }
  );
  const truncated = result.truncated || (result.totalCount !== null && result.totalCount > result.items.length);
  return { runs: result.items.map(publicRun), truncated, totalCount: result.totalCount };
}

export async function probeWorkflowRuns(client, repo) {
  const { data } = await client.get(`${repoPath(repo)}/actions/runs`, { per_page: 1 });
  if (!Array.isArray(data?.workflow_runs)) throw shapeError();
  return data.workflow_runs[0]?.created_at ?? null;
}

function severityOf(value) {
  return typeof value === "string" ? value.toLowerCase() : "";
}

export function dependabotSeverity(alert) {
  const severity = severityOf(alert?.security_advisory?.severity) || severityOf(alert?.security_vulnerability?.severity);
  return SEVERITIES.includes(severity) ? severity : "unknown";
}

export function codeScanningSeverity(alert) {
  const severity = severityOf(alert?.rule?.security_severity_level);
  return SEVERITIES.includes(severity) ? severity : "other";
}

function countBySeverity(items, classify, buckets) {
  const counts = Object.fromEntries(buckets.map((bucket) => [bucket, 0]));
  for (const item of items) counts[classify(item)] += 1;
  return counts;
}

export async function fetchDependabotOpen(client, repo) {
  const result = await fetchPages(client, `${repoPath(repo)}/dependabot/alerts`, { state: "open" }, { maxPages: 20 });
  return {
    counts: countBySeverity(result.items, dependabotSeverity, [...SEVERITIES, "unknown"]),
    total: result.items.length,
    truncated: result.truncated,
  };
}

export const DEPENDABOT_STATES = ["open", "dismissed", "fixed", "auto_dismissed"];

function textOrNull(value) {
  return typeof value === "string" && value !== "" ? value : null;
}

export function publicDependabotAlert(alert, repo) {
  const advisory = alert?.security_advisory ?? {};
  const vulnerability = alert?.security_vulnerability ?? {};
  const dependency = alert?.dependency ?? {};
  const pkg = dependency.package ?? vulnerability.package ?? {};
  const fixedAt = textOrNull(alert?.fixed_at);
  const dismissedAt = textOrNull(alert?.dismissed_at) ?? textOrNull(alert?.auto_dismissed_at);
  return {
    repo: repo.key,
    number: typeof alert?.number === "number" ? alert.number : null,
    state: textOrNull(alert?.state),
    severity: dependabotSeverity(alert),
    ghsaId: textOrNull(advisory.ghsa_id),
    cveId: textOrNull(advisory.cve_id),
    summary: textOrNull(advisory.summary),
    package: { name: textOrNull(pkg.name), ecosystem: textOrNull(pkg.ecosystem) },
    manifestPath: textOrNull(dependency.manifest_path),
    scope: textOrNull(dependency.scope),
    vulnerableVersionRange: textOrNull(vulnerability.vulnerable_version_range),
    firstPatchedVersion: textOrNull(vulnerability.first_patched_version?.identifier),
    createdAt: textOrNull(alert?.created_at),
    updatedAt: textOrNull(alert?.updated_at),
    ...(fixedAt !== null ? { fixedAt } : {}),
    ...(dismissedAt !== null ? { dismissedAt } : {}),
    htmlUrl: textOrNull(alert?.html_url),
  };
}

export async function fetchDependabotAlerts(client, repo, { states, severities, limit }) {
  const query = { sort: "created", direction: "desc" };
  if (states.length > 0) query.state = states.join(",");
  if (severities.length > 0) query.severity = severities.join(",");
  const result = await fetchPages(client, `${repoPath(repo)}/dependabot/alerts`, query, { maxPages: Math.ceil(limit / PER_PAGE) });
  return {
    alerts: result.items.slice(0, limit).map((alert) => publicDependabotAlert(alert, repo)),
    truncated: result.truncated || result.items.length > limit,
  };
}

export async function fetchCodeScanningOpen(client, repo) {
  const result = await fetchPages(client, `${repoPath(repo)}/code-scanning/alerts`, { state: "open" }, { maxPages: 20 });
  return {
    counts: countBySeverity(result.items, codeScanningSeverity, [...SEVERITIES, "other"]),
    total: result.items.length,
    truncated: result.truncated,
  };
}

export async function probeAlerts(client, repo, kind) {
  const { data } = await client.get(`${repoPath(repo)}/${kind}/alerts`, { state: "open", per_page: 1 });
  if (!Array.isArray(data)) throw shapeError();
  return true;
}

function eventDateMs(commit) {
  return toMs(commit?.commit?.committer?.date) ?? toMs(commit?.commit?.author?.date);
}

function oldestOf(values) {
  return values.length === 0 ? null : values.reduce((min, value) => Math.min(min, value), Infinity);
}

export async function fetchCommits(client, repo, { sinceIso, untilIso }) {
  let result;
  try {
    result = await fetchPages(client, `${repoPath(repo)}/commits`, { since: sinceIso, until: untilIso });
  } catch (error) {
    if (error?.status === 409) return { events: [], skipped: 0, truncated: false, oldestMs: null };
    throw error;
  }
  const dates = result.items.map(eventDateMs);
  const events = dates.filter((ms) => ms !== null).map((ms) => ({ ms }));
  return { events, skipped: dates.length - events.length, truncated: result.truncated, oldestMs: oldestOf(events.map((event) => event.ms)) };
}

export async function fetchPulls(client, repo, { sinceMs }) {
  const result = await fetchPages(
    client,
    `${repoPath(repo)}/pulls`,
    { state: "all", sort: "updated", direction: "desc" },
    { stop: (batch) => batch.some((item) => (toMs(item?.updated_at) ?? Infinity) < sinceMs) }
  );
  const events = [];
  let skipped = 0;
  for (const pull of result.items) {
    const createdMs = toMs(pull?.created_at);
    if (createdMs === null) {
      skipped += 1;
      continue;
    }
    events.push({ createdMs, mergedMs: toMs(pull?.merged_at) });
  }
  const updated = result.items.map((item) => toMs(item?.updated_at)).filter((ms) => ms !== null);
  return { events, skipped, truncated: result.truncated, oldestMs: oldestOf(updated) };
}

export async function fetchIssues(client, repo, { sinceIso }) {
  const result = await fetchPages(client, `${repoPath(repo)}/issues`, { state: "all", since: sinceIso, sort: "updated", direction: "desc" });
  const events = [];
  let skipped = 0;
  for (const issue of result.items) {
    if (issue?.pull_request !== undefined) continue;
    const createdMs = toMs(issue?.created_at);
    if (createdMs === null) {
      skipped += 1;
      continue;
    }
    events.push({ createdMs, closedMs: toMs(issue?.closed_at) });
  }
  const updated = result.items.map((item) => toMs(item?.updated_at)).filter((ms) => ms !== null);
  return { events, skipped, truncated: result.truncated, oldestMs: oldestOf(updated) };
}

export function isActionsUsage(item) {
  return /^actions$/i.test(String(item?.product ?? "")) && /minute/i.test(String(item?.unitType ?? ""));
}

export async function fetchActionsUsage(client, owner, { year, month }) {
  const { data } = await client.get(`/users/${pathSegment(owner)}/settings/billing/usage`, { year, month });
  if (!Array.isArray(data?.usageItems)) throw shapeError();
  let minutes = 0;
  for (const item of data.usageItems) {
    if (!isActionsUsage(item)) continue;
    const quantity = Number(item.quantity);
    if (!Number.isFinite(quantity)) throw shapeError();
    minutes += quantity;
  }
  return { minutes: Math.round(minutes * 100) / 100, items: data.usageItems.length };
}
