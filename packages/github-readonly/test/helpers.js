import assert from "node:assert/strict";
import { createClient } from "../src/client.js";

export const TOKEN = "github_pat_11TESTTOKEN0123456789abcdef";
export const NOW = new Date("2026-11-18T12:00:00Z");
export const REPOS = [
  { key: "acme/web", owner: "acme", name: "web", project: "alpha" },
  { key: "acme/api", owner: "acme", name: "api", project: "beta" },
];
export const PII_MARKERS = ["octocat-login", "secret-title", "person@example.test", "secret commit message"];

export function json(body, init = {}) {
  const { headers = {}, ...rest } = init;
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
    ...rest,
  });
}

export function githubFail(status, message = "Not Found", headers = {}) {
  return json({ message, documentation_url: "https://docs.github.com/rest" }, { status, headers });
}

export function makeFetch(route) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const call = {
      url: parsed,
      path: parsed.pathname,
      method: init.method,
      headers: init.headers,
      query: Object.fromEntries(parsed.searchParams),
    };
    calls.push(call);
    return route(call, calls.length);
  };
  return { fetchImpl, calls };
}

export function makeContext(route, { repos = REPOS, owner = null, accountProject = null, timeZone = "UTC", now = () => NOW.getTime() } = {}) {
  const { fetchImpl, calls } = makeFetch(route);
  const delays = [];
  const sleep = async (ms) => {
    delays.push(ms);
  };
  const config = { token: TOKEN, repos, timeZone, owner, accountProject };
  const client = createClient({ token: TOKEN, fetchImpl, sleep, now });
  return { client, config, calls, delays };
}

export function run(createdAt, conclusion = "success", { name = "CI", seconds = 60, status = "completed", event = "push" } = {}) {
  const start = Date.parse(createdAt);
  return {
    id: start,
    name,
    status,
    conclusion: status === "completed" ? conclusion : null,
    event,
    created_at: createdAt,
    run_started_at: createdAt,
    updated_at: new Date(start + seconds * 1000).toISOString(),
    actor: { login: "octocat-login" },
    head_commit: { message: "secret commit message" },
  };
}

export function commit(iso) {
  return {
    sha: `sha${Date.parse(iso)}`,
    commit: {
      author: { name: "Person", email: "person@example.test", date: iso },
      committer: { name: "Person", email: "person@example.test", date: iso },
      message: "secret commit message",
    },
    author: { login: "octocat-login" },
  };
}

export function pull(createdAt, mergedAt = null, updatedAt = mergedAt ?? createdAt) {
  return {
    number: Date.parse(createdAt) % 100000,
    title: "secret-title",
    state: mergedAt ? "closed" : "open",
    created_at: createdAt,
    merged_at: mergedAt,
    updated_at: updatedAt,
    user: { login: "octocat-login" },
  };
}

export function issue(createdAt, closedAt = null, { isPull = false, updatedAt = closedAt ?? createdAt } = {}) {
  return {
    number: Date.parse(createdAt) % 100000,
    title: "secret-title",
    created_at: createdAt,
    closed_at: closedAt,
    updated_at: updatedAt,
    user: { login: "octocat-login" },
    ...(isPull ? { pull_request: { url: "https://api.github.com/x" } } : {}),
  };
}

export function dependabotAlert(severity) {
  return { number: 1, state: "open", security_advisory: { severity, summary: "secret-title" }, security_vulnerability: { severity } };
}

export function dependabotDetailAlert(number, severity, { state = "open", packageName = "example-lib", fixedAt = null, dismissedAt = null } = {}) {
  return {
    number,
    state,
    dependency: { package: { ecosystem: "npm", name: packageName }, manifest_path: "package-lock.json", scope: "runtime" },
    security_advisory: {
      ghsa_id: `GHSA-aaaa-bbbb-${String(number).padStart(4, "0")}`,
      cve_id: `CVE-2026-${10000 + number}`,
      summary: `Prototype pollution in ${packageName}`,
      description: "secret-title",
      severity,
      identifiers: [{ type: "GHSA", value: "x" }],
    },
    security_vulnerability: {
      package: { ecosystem: "npm", name: packageName },
      severity,
      vulnerable_version_range: "< 2.0.1",
      first_patched_version: { identifier: "2.0.1" },
    },
    url: `https://api.github.com/repos/acme/web/dependabot/alerts/${number}`,
    html_url: `https://github.com/acme/web/security/dependabot/${number}`,
    created_at: "2026-11-10T10:00:00Z",
    updated_at: "2026-11-12T10:00:00Z",
    dismissed_at: dismissedAt,
    dismissed_by: dismissedAt === null ? null : { login: "octocat-login" },
    dismissed_reason: dismissedAt === null ? null : "tolerable_risk",
    dismissed_comment: dismissedAt === null ? null : "secret commit message",
    fixed_at: fixedAt,
    auto_dismissed_at: null,
  };
}

export function scanningAlert(level, severity = "warning") {
  return { number: 1, state: "open", rule: { severity, security_severity_level: level, description: "secret-title" } };
}

export function linkHeader(nextUrl) {
  return { link: `<${nextUrl}>; rel="next", <${nextUrl}>; rel="last"` };
}

export function repoBody(path) {
  const [, , owner, name] = path.split("/");
  return {
    id: 1,
    full_name: `${owner}/${name}`,
    default_branch: "main",
    visibility: "private",
    private: true,
    archived: false,
    pushed_at: name === "web" ? "2026-11-17T10:00:00Z" : "2026-11-10T10:00:00Z",
    owner: { login: "octocat-login" },
  };
}

export function healthyRoute(call) {
  const { path } = call;
  if (path === "/user") {
    return json({ login: "octocat-login", email: "person@example.test" }, {
      headers: { "github-authentication-token-expiration": "2027-06-01 00:00:00 UTC", "x-ratelimit-remaining": "4990", "x-ratelimit-limit": "5000" },
    });
  }
  if (/^\/repos\/[^/]+\/[^/]+$/.test(path)) return json(repoBody(path));
  if (path.endsWith("/actions/runs")) return json({ total_count: 1, workflow_runs: [run("2026-11-17T10:00:00Z")] });
  if (path.endsWith("/dependabot/alerts")) return json([dependabotAlert("high")]);
  if (path.endsWith("/code-scanning/alerts")) return json([scanningAlert("critical")]);
  if (path.startsWith("/users/") && path.endsWith("/settings/billing/usage")) {
    return json({ usageItems: [{ product: "Actions", unitType: "Minutes", quantity: 100, sku: "linux" }] });
  }
  throw new Error(`unexpected ${call.method} ${path}`);
}

export function makeFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, schema, handler) {
      tools.set(name, { description, schema, handler });
    },
    async call(name, args = {}) {
      return tools.get(name).handler(args);
    },
  };
}

export function parseText(result) {
  return JSON.parse(result.content[0].text);
}

function assertIso(value) {
  assert.equal(typeof value, "string");
  assert.ok(!Number.isNaN(Date.parse(value)), `not an ISO date: ${value}`);
}

export function assertHealthShape(health) {
  assert.equal(health.contractVersion, 1);
  assert.equal(typeof health.ok, "boolean");
  assertIso(health.checkedAt);
  assert.ok(["valid", "expiring", "expired", "unknown"].includes(health.credential.state));
  assert.ok(health.credential.expiresAt === null || typeof health.credential.expiresAt === "string");
  assert.ok(health.coverage.from === null || typeof health.coverage.from === "string");
  assert.ok(health.latestDataAt === null || typeof health.latestDataAt === "string");
  for (const value of Object.values(health.details)) {
    assert.ok(["string", "number", "boolean"].includes(typeof value) || value === null);
  }
  assert.ok(Array.isArray(health.problems));
  for (const problem of health.problems) assert.equal(typeof problem, "string");
}

export function assertSnapshotShape(snapshot) {
  assert.equal(snapshot.contractVersion, 1);
  assert.match(snapshot.revision, /^[0-9a-f]{64}$/);
  assertIso(snapshot.period.from);
  assertIso(snapshot.period.to);
  assertIso(snapshot.generatedAt);
  assert.equal(snapshot.rawRef, null);
  assert.ok(Array.isArray(snapshot.notes));
  for (const series of snapshot.series) {
    assert.equal(typeof series.metric, "string");
    assert.equal(typeof series.unit, "string");
    assert.equal(typeof series.dimensions.project, "string");
    for (const value of Object.values(series.dimensions)) assert.equal(typeof value, "string");
    assert.ok(series.points.length > 0);
    for (const point of series.points) {
      assert.match(point.from, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(point.to, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(point.value === null || typeof point.value === "number");
      assert.ok(["complete", "partial", "unknown"].includes(point.completeness));
      if (point.value === null) assert.equal(point.completeness, "unknown");
    }
  }
}

export function assertNoPii(value) {
  const text = JSON.stringify(value);
  for (const marker of PII_MARKERS) assert.ok(!text.includes(marker), `leaked ${marker}`);
  assert.ok(!text.includes(TOKEN));
}

export function seriesOf(snapshot, metric, repo = null, severity = null) {
  return snapshot.series.find(
    (item) => item.metric === metric && (repo === null || item.dimensions.repo === repo) && (severity === null || item.dimensions.severity === severity)
  );
}
