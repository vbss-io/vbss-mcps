import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createClient } from "../src/client.js";
import { createStateStore } from "../src/state.js";
import { createTiktokApi } from "../src/tiktok.js";

export const CLIENT_KEY = "aw-client-key-123";
export const CLIENT_SECRET = "client-secret-value-9876";
export const REDIRECT_URI = "https://example.test/callback/";
export const STATE_PATH = resolve("fake-state-dir", "tiktok-state.json");
export const NOW = new Date("2026-11-18T12:00:00Z");
export const ACCOUNTS = [
  { key: "retro", project: "proj-retro", seedRefreshToken: null },
  { key: "imag", project: "proj-imag", seedRefreshToken: null },
];

export const ACCESS = "act.access-token-aaaaaaaaaaaa";
export const REFRESH = "rft.refresh-token-bbbbbbbbbbbb";
export const ROTATED = "rft.rotated-token-cccccccccccc";

export function json(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

export function apiOk(data) {
  return json({ data, error: { code: "ok", message: "", log_id: "log1" } });
}

export function apiFail(status, code, message = "failure", headers = {}) {
  return json({ error: { code, message, log_id: "log2" } }, { status, headers });
}

export function tokenFail(status, error, description = "bad request") {
  return json({ error, error_description: description, log_id: "log3" }, { status });
}

export function tokenOk(overrides = {}) {
  return json({
    access_token: ACCESS,
    expires_in: 86400,
    refresh_token: ROTATED,
    refresh_expires_in: 31536000,
    scope: "user.info.basic,user.info.stats,video.list",
    token_type: "Bearer",
    open_id: "open-id-1",
    ...overrides,
  });
}

export function makeFs(initial = {}) {
  const files = new Map(Object.entries(initial));
  const mtimes = new Map();
  const ops = [];
  const missing = (path) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  const fs = {
    files,
    mtimes,
    ops,
    failOn: null,
    failCounts: {},
    async readFile(path) {
      ops.push(["read", path]);
      if (!files.has(path)) throw missing(path);
      return files.get(path);
    },
    async writeFile(path, data, options) {
      ops.push([path.endsWith(".lock") ? "lock" : "write", path, options?.mode, options?.flag]);
      if (options?.flag === "wx" && files.has(path)) throw Object.assign(new Error("exists"), { code: "EEXIST" });
      if (fs.failOn === "write" && !path.endsWith(".lock")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      files.set(path, data);
      mtimes.set(path, Date.now());
    },
    async rename(from, to) {
      ops.push(["rename", from, to]);
      if (fs.failCounts.rename > 0) {
        fs.failCounts.rename -= 1;
        throw Object.assign(new Error("busy"), { code: fs.failCode ?? "EPERM" });
      }
      if (fs.failOn === "rename") throw Object.assign(new Error("denied"), { code: fs.failCode ?? "EPERM" });
      files.set(to, files.get(from));
      files.delete(from);
    },
    async stat(path) {
      if (!files.has(path)) throw missing(path);
      return { mtimeMs: mtimes.get(path) ?? Date.now() };
    },
    async mkdir(path) {
      ops.push(["mkdir", path]);
      if (fs.failOn === "mkdir") throw Object.assign(new Error("exists"), { code: "EEXIST" });
    },
    async rm(path) {
      ops.push([path.endsWith(".lock") ? "unlock" : "rm", path]);
      files.delete(path);
    },
  };
  return fs;
}

export function stateOf(fs) {
  return JSON.parse(fs.files.get(STATE_PATH));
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
      body: init.body,
      form: init.headers["Content-Type"] === "application/x-www-form-urlencoded" ? Object.fromEntries(new URLSearchParams(init.body)) : null,
      json: init.headers["Content-Type"] === "application/json" ? JSON.parse(init.body) : null,
    };
    calls.push(call);
    return route(call, calls.length);
  };
  return { fetchImpl, calls };
}

export function validState(overrides = {}) {
  return {
    version: 1,
    accounts: {
      retro: {
        accessToken: ACCESS,
        accessExpiresAt: "2026-11-19T12:00:00.000Z",
        refreshToken: REFRESH,
        refreshExpiresAt: "2027-05-01T00:00:00.000Z",
        scope: "user.info.basic,user.info.stats,video.list",
        history: {},
      },
      imag: {
        accessToken: ACCESS,
        accessExpiresAt: "2026-11-19T12:00:00.000Z",
        refreshToken: REFRESH,
        refreshExpiresAt: "2027-05-01T00:00:00.000Z",
        scope: "user.info.basic,user.info.stats,video.list",
        history: {},
      },
      ...overrides,
    },
  };
}

export function makeContext(route, { state = validState(), accounts = ACCOUNTS, timezone = "UTC", now = NOW, fsOverride, storeSleep } = {}) {
  const fs = fsOverride ?? makeFs(state === null ? {} : { [STATE_PATH]: JSON.stringify(state) });
  const { fetchImpl, calls } = makeFetch(route);
  const delays = [];
  const sleep = async (ms) => {
    delays.push(ms);
  };
  const clock = { ms: now.getTime() };
  const clockNow = () => new Date(clock.ms);
  const config = {
    clientKey: CLIENT_KEY,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT_URI,
    accounts,
    stateFile: STATE_PATH,
    timezone,
    pkce: false,
    secrets: [CLIENT_SECRET],
  };
  const lockDelays = [];
  const store = createStateStore({
    path: STATE_PATH,
    fs,
    sleep: storeSleep ?? (async (ms) => {
      lockDelays.push(ms);
    }),
  });
  const client = createClient({ secrets: config.secrets, fetchImpl, sleep });
  const api = createTiktokApi({ config, store, client, now: clockNow });
  return { api, store, client, config, fs, calls, delays, lockDelays, clock, now: clockNow };
}

export function video(iso, extra = {}) {
  const seconds = Math.floor(Date.parse(iso) / 1000);
  return {
    id: `v${seconds}`,
    create_time: seconds,
    duration: 30,
    view_count: 100,
    like_count: 10,
    comment_count: 2,
    share_count: 1,
    title: "secret title",
    video_description: "secret description",
    ...extra,
  };
}

export function healthyRoute(call) {
  if (call.path === "/v2/user/info/") {
    return apiOk({ user: { follower_count: 120, following_count: 5, likes_count: 900, video_count: 12 } });
  }
  if (call.path === "/v2/video/list/") {
    return apiOk({ videos: [video("2026-11-10T10:00:00Z"), video("2026-10-05T10:00:00Z")], cursor: 1, has_more: false });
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
  assert.equal("range" in snapshot, false);
  assert.ok(Array.isArray(snapshot.notes));
  for (const series of snapshot.series) {
    assert.equal(typeof series.metric, "string");
    assert.equal(typeof series.unit, "string");
    assert.match(series.dimensions.project, /^[A-Za-z0-9_.-]+$/);
    assert.match(series.dimensions.account, /^[A-Za-z0-9_.-]+$/);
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

export function findSeries(snapshot, account, metric) {
  return snapshot.series.find((item) => item.dimensions.account === account && item.metric === metric);
}
