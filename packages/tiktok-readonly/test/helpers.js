import assert from "node:assert/strict";
import path from "node:path";
import { createClient } from "../src/client.js";
import { createStore } from "../src/store.js";
import { createTiktokApi } from "../src/tiktok.js";
import { createTokenManager } from "../src/token.js";
import { sha256 } from "../src/util.js";

export const CLIENT_KEY = "aw-client-key-123";
export const CLIENT_SECRET = "client-secret-value-9876";
export const REDIRECT_URI = "https://example.test/callback/";
export const NOW = new Date("2026-11-18T12:00:00Z");
export const ACCOUNTS = [
  { key: "retro", project: "proj-retro", seedRefreshToken: null },
  { key: "imag", project: "proj-imag", seedRefreshToken: null },
];

export const ACCESS = "act.access-token-aaaaaaaaaaaa";
export const REFRESH = "rft.refresh-token-bbbbbbbbbbbb";
export const ROTATED = "rft.rotated-token-cccccccccccc";
export const STATE_DIR = path.resolve("fake-tiktok-state");
export const at = (...parts) => path.join(STATE_DIR, ...parts);
export const sha = sha256;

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

export function makeFs(initial = {}, { files = new Map(), dirs = new Set(), clock = { ms: NOW.getTime() } } = {}) {
  for (const [key, value] of Object.entries(initial)) files.set(key, value);
  const mtimes = (files.mtimes ??= new Map());
  const ops = [];
  const queued = new Map();
  const stamp = (target) => mtimes.set(target, clock.ms);
  const error = (code, target) => Object.assign(new Error(`${code} ${target}`), { code });
  const inject = (method, ...errors) => queued.set(method, [...(queued.get(method) ?? []), ...errors]);
  const maybeFail = (method, target) => {
    const queue = queued.get(method);
    if (queue && queue.length > 0) {
      const next = queue.shift();
      if (next !== null) throw error(next, target);
    }
  };
  return {
    files,
    dirs,
    mtimes,
    ops,
    inject,
    async readFile(target) {
      ops.push(["readFile", target]);
      maybeFail("readFile", target);
      if (!files.has(target)) throw error("ENOENT", target);
      return files.get(target);
    },
    async writeFile(target, data) {
      ops.push(["writeFile", target]);
      maybeFail("writeFile", target);
      files.set(target, data);
      stamp(target);
    },
    async rename(from, to) {
      ops.push(["rename", from, to]);
      maybeFail("rename", from);
      if (!files.has(from)) throw error("ENOENT", from);
      files.set(to, files.get(from));
      files.delete(from);
      stamp(to);
    },
    async mkdir(target) {
      ops.push(["mkdir", target]);
      maybeFail("mkdir", target);
      if (dirs.has(target)) throw error("EEXIST", target);
      dirs.add(target);
    },
    async rm(target) {
      ops.push(["rm", target]);
      files.delete(target);
    },
    async stat(target) {
      ops.push(["stat", target]);
      maybeFail("stat", target);
      if (!files.has(target)) throw error("ENOENT", target);
      return { mtimeMs: mtimes.get(target) ?? clock.ms };
    },
    async readdir(target) {
      ops.push(["readdir", target]);
      maybeFail("readdir", target);
      const prefix = target + path.sep;
      const names = new Set();
      for (const key of [...files.keys(), ...dirs]) {
        if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split(path.sep)[0]);
      }
      if (names.size === 0 && !dirs.has(target)) throw error("ENOENT", target);
      return [...names];
    },
    async open(target, flags) {
      ops.push(["open", target, flags]);
      maybeFail("open", target);
      if (files.has(target)) throw error("EEXIST", target);
      files.set(target, "");
      stamp(target);
      return {
        async writeFile(data) {
          maybeFail("handleWrite", target);
          files.set(target, data);
        },
        async close() {},
      };
    },
  };
}

export function iso(ms) {
  return new Date(ms).toISOString();
}

export function row(overrides = {}) {
  return {
    accessToken: ACCESS,
    accessExpiresAt: iso(NOW.getTime() + 24 * 3600000),
    refreshToken: REFRESH,
    refreshExpiresAt: iso(NOW.getTime() + 180 * 86400000),
    refreshHash: sha256(REFRESH),
    scope: "user.info.basic,user.info.stats,video.list",
    obtainedAt: iso(NOW.getTime() - 3600000),
    source: "auth",
    fromSeq: null,
    ...overrides,
  };
}

export function chain(key, ...rows) {
  const files = {};
  rows.forEach((value, index) => {
    files[at("tokens", key, `${String(index + 1).padStart(6, "0")}.json`)] = JSON.stringify(value);
  });
  return files;
}

export function defaultFiles(...overrides) {
  return Object.assign({}, chain("retro", row()), chain("imag", row()), ...overrides);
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

export function makeContext(
  route,
  { files = defaultFiles(), accounts = ACCOUNTS, timezone = "UTC", now = NOW, sharedFiles, sharedDirs, clock = { ms: now.getTime() }, storeOptions = {}, advanceOnSleep = false } = {}
) {
  const { fetchImpl, calls } = makeFetch(route);
  const fs = makeFs(files, { files: sharedFiles ?? new Map(), dirs: sharedDirs ?? new Set(), clock });
  const delays = [];
  const sleep = async (ms) => {
    delays.push(ms);
  };
  const config = {
    clientKey: CLIENT_KEY,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT_URI,
    accounts,
    stateDir: STATE_DIR,
    timezone,
    pkce: false,
    secrets: [CLIENT_SECRET],
  };
  const client = createClient({ secrets: config.secrets, fetchImpl, sleep });
  const storeSleep = advanceOnSleep
    ? async (ms) => {
        clock.ms += ms;
      }
    : async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
      };
  const store = createStore({ dir: STATE_DIR, fs, sleep: storeSleep, now: () => clock.ms, ...storeOptions });
  const nowDate = () => new Date(clock.ms);
  const tokens = createTokenManager({ store, client, config, now: nowDate });
  const api = createTiktokApi({ config, tokens, client, now: nowDate });
  return { api, store, tokens, client, config, fs, calls, delays, clock, now: nowDate };
}

export function viewOf(ctx, key = "retro") {
  const files = ctx.fs.files;
  const under = (...parts) => {
    const prefix = at(...parts) + path.sep;
    return [...files.keys()].filter((name) => name.startsWith(prefix)).map((name) => [name.slice(prefix.length), files.get(name)]);
  };
  const parse = (raw) => {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };
  const tokens = under("tokens", key)
    .map(([name, raw]) => ({ seq: Number(name.slice(0, 6)), ...parse(raw) }))
    .sort((x, y) => x.seq - y.seq);
  return {
    tokens,
    current: tokens.at(-1) ?? null,
    invalid: under("invalid", key).map(([name]) => Number(name)).sort((x, y) => x - y),
    rejected: under("rejected", key).map(([name]) => Number(name)).sort((x, y) => x - y),
    seeds: under("seeds", key).map(([name]) => name),
    refresh: under("refresh", key).map(([name]) => name).sort(),
    history: Object.fromEntries(under("history", key).filter(([name]) => name.endsWith(".json")).map(([name, raw]) => [name.slice(0, 10), parse(raw)])),
    leftovers: [...files.keys()].filter((name) => name.endsWith(".tmp")),
  };
}

export function video(iso8601, extra = {}) {
  const seconds = Math.floor(Date.parse(iso8601) / 1000);
  return {
    id: `${seconds}`,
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
