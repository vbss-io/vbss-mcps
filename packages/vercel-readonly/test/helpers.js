import assert from "node:assert/strict";
import { createClient } from "../src/client.js";

export const TOKEN = "vc-test-token-1234567890abcdef";
export const TEAM = "team_demo123";
export const NOW = new Date("2026-11-18T12:00:00Z");
export const PROJECTS = [
  { key: "web-app", project: "alpha" },
  { key: "prj_bbb222", project: "beta" },
];

export function json(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

export function vercelFail(status, message, { code = "forbidden", invalidToken = false, headers = {} } = {}) {
  return json({ error: { code, message, ...(invalidToken ? { invalidToken: true } : {}) } }, { status, headers });
}

export function deployment(iso, state = "READY", target = "production", extra = {}) {
  const ms = Date.parse(iso);
  return {
    uid: `dpl_${ms}`,
    name: "web-app",
    url: `web-app-${ms}.example.test`,
    created: ms,
    state,
    target,
    ...extra,
  };
}

export function deploymentsPage(items, next = null) {
  return json({ deployments: items, pagination: { count: items.length, next, prev: null } });
}

export function makeFetch(route) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const call = {
      url: parsed,
      path: parsed.pathname,
      method: init.method,
      body: init.body === undefined ? null : JSON.parse(init.body),
      headers: init.headers,
      query: Object.fromEntries(parsed.searchParams),
    };
    calls.push(call);
    return route(call, calls.length);
  };
  return { fetchImpl, calls };
}

export function makeContext(route, { projects = PROJECTS, teamId = null, features = new Set(), webAnalyticsWindowMonths = null } = {}) {
  const { fetchImpl, calls } = makeFetch(route);
  const delays = [];
  const sleep = async (ms) => {
    delays.push(ms);
  };
  const config = { token: TOKEN, teamId, projects, features, webAnalyticsWindowMonths };
  const client = createClient({ token: TOKEN, teamId, fetchImpl, sleep });
  return { client, config, calls, delays };
}

export function projectBody(key) {
  return {
    id: key.startsWith("prj_") ? key : `prj_${key}`,
    name: key,
    framework: "nextjs",
    createdAt: Date.parse("2026-01-01T00:00:00Z"),
    updatedAt: Date.parse("2026-11-10T00:00:00Z"),
  };
}

export function healthyRoute(call) {
  if (call.path === "/v5/user/tokens/current") return vercelFail(404, "not found", { code: "not_found" });
  if (call.path === "/v2/user") return json({ user: { id: "u1", username: "demo-user", email: "demo@example.test" } });
  if (call.path.startsWith("/v2/teams/")) return json({ id: TEAM, slug: "demo-team", name: "Demo" });
  if (call.path.startsWith("/v9/projects/")) return json(projectBody(decodeURIComponent(call.path.split("/")[3])));
  if (call.path === "/v7/deployments") {
    return deploymentsPage([deployment("2026-11-17T10:00:00Z"), deployment("2026-11-16T10:00:00Z", "ERROR")]);
  }
  throw new Error(`unexpected ${call.method} ${call.path}`);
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
  assert.ok(health.coverage.to === null || typeof health.coverage.to === "string");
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
  assert.ok(snapshot.rawRef === null || typeof snapshot.rawRef === "string");
  assert.ok(Array.isArray(snapshot.notes));
  for (const series of snapshot.series) {
    assert.equal(typeof series.metric, "string");
    assert.equal(typeof series.unit, "string");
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

export function builtDeployment(iso, { state = "READY", target = "production", seconds = null, errorCode, oom = false, extra = {} } = {}) {
  const created = Date.parse(iso);
  const buildingAt = created + 1000;
  return deployment(iso, state, target, {
    buildingAt,
    ...(seconds === null ? {} : { ready: buildingAt + seconds * 1000 }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(oom ? { oomReport: "out-of-memory" } : {}),
    ...extra,
  });
}

export function echoed(call, data) {
  return json({ version: 1, query: { since: call.query.since, until: call.query.until }, data });
}

export function jsonl(rows) {
  return new Response(rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n"), {
    status: 200,
    headers: { "content-type": "application/jsonl" },
  });
}

export function allFeatures() {
  return new Set(["web-analytics", "billing", "domains", "observability"]);
}
