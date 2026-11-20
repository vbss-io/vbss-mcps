import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { createClient } from "../src/client.js";
import { createStateStore } from "../src/state.js";
import { createTokenManager } from "../src/token.js";
import { addDays } from "../src/util.js";

export const SEED = "IGAAseed-token-1234567890abcdef";
export const SEED_B = "IGAAseed-token-b-1234567890abcdef";
export const REFRESHED = "IGAArefreshed-token-1234567890abcdef";
export const NOW = new Date("2026-11-18T12:00:00Z");
export const STATE_FILE = path.resolve("/ig-test/state.json");
export const USER_ID = "17841400000000001";
export const ACCOUNTS = [
  { key: "ridgeline", project: "proj-retro", envName: "INSTAGRAM_RIDGELINE_TOKEN", seedToken: SEED },
];
export const TWO_ACCOUNTS = [
  ...ACCOUNTS,
  { key: "indigo", project: "proj-indigo", envName: "INSTAGRAM_INDIGO_TOKEN", seedToken: SEED_B },
];

export function json(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

export function igFail(status, message, { code = 100, headers = {} } = {}) {
  return json({ error: { message, type: "OAuthException", code, fbtrace_id: "trace" } }, { status, headers });
}

export function makeFs(initial = {}, { files = new Map(), clock = { now: NOW } } = {}) {
  for (const [key, value] of Object.entries(initial)) files.set(key, value);
  const mtimes = new Map();
  const ops = [];
  const failures = new Set();
  const stamp = (target) => mtimes.set(target, clock.now.getTime());
  const notFound = (target) => Object.assign(new Error(`ENOENT ${target}`), { code: "ENOENT" });
  return {
    files,
    mtimes,
    ops,
    failures,
    async readFile(target) {
      ops.push(["readFile", target]);
      if (!files.has(target)) throw notFound(target);
      return files.get(target);
    },
    async writeFile(target, data) {
      ops.push(["writeFile", target]);
      if (failures.has("writeFile")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      files.set(target, data);
      stamp(target);
    },
    async rename(from, to) {
      ops.push(["rename", from, to]);
      if (failures.has("rename")) throw Object.assign(new Error("denied"), { code: "EPERM" });
      if (failures.has("renameOnce")) {
        failures.delete("renameOnce");
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      if (!files.has(from)) throw notFound(from);
      files.set(to, files.get(from));
      files.delete(from);
      stamp(to);
    },
    async mkdir(target) {
      ops.push(["mkdir", target]);
      if (failures.has("mkdirDenied")) throw Object.assign(new Error("denied"), { code: "EACCES" });
      throw Object.assign(new Error("exists"), { code: "EEXIST" });
    },
    async rm(target) {
      ops.push(["rm", target]);
      files.delete(target);
    },
    async stat(target) {
      ops.push(["stat", target]);
      if (!files.has(target)) throw notFound(target);
      return { mtimeMs: mtimes.get(target) ?? clock.now.getTime() };
    },
    async open(target, flags) {
      ops.push(["open", target, flags]);
      if (failures.has("openDenied")) throw Object.assign(new Error("denied"), { code: "EACCES" });
      if (files.has(target)) throw Object.assign(new Error("exists"), { code: "EEXIST" });
      files.set(target, "");
      stamp(target);
      return {
        async writeFile(data) {
          if (failures.has("lockWrite")) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
          files.set(target, data);
        },
        async close() {},
      };
    },
  };
}

export function makeFetch(route) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const call = {
      url: parsed,
      href: String(url),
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

export function makeContext(route, { accounts = ACCOUNTS, files = {}, timezone = "UTC", now = NOW, sharedFiles, clock = { now }, store: storeOptions = {} } = {}) {
  const { fetchImpl, calls } = makeFetch(route);
  const fs = makeFs(files, { files: sharedFiles ?? new Map(), clock });
  const delays = [];
  const sleep = async (ms) => {
    delays.push(ms);
  };
  const client = createClient({ fetchImpl, version: "v27.0", sleep });
  const store = createStateStore({
    file: STATE_FILE,
    fs,
    sleep: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
    now: () => clock.now.getTime(),
    ...storeOptions,
  });
  const tokens = createTokenManager({ store, client, now: () => clock.now });
  const config = { accounts, stateFile: STATE_FILE, timezone, apiVersion: "v27.0" };
  return { client, config, store, tokens, fs, calls, delays, clock, splitTypes: new Set() };
}

export function sha(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function stateOf(ctx) {
  return JSON.parse(ctx.fs.files.get(STATE_FILE));
}

export function seededState(entries) {
  return { [STATE_FILE]: JSON.stringify({ version: 1, accounts: entries }) };
}

export function profileBody(overrides = {}) {
  return {
    user_id: USER_ID,
    id: "9999",
    username: "ridgeline.example.org",
    account_type: "BUSINESS",
    followers_count: 1200,
    follows_count: 80,
    media_count: 42,
    ...overrides,
  };
}

export function seriesBody(metric, days, valueOf = (day) => Number(day.slice(8, 10))) {
  return {
    data: [{
      name: metric,
      period: "day",
      values: days.map((day) => ({ value: valueOf(day), end_time: `${addDays(day, 1)}T08:00:00+0000` })),
    }],
  };
}

export function totalBody(metric, value) {
  return { data: [{ name: metric, period: "day", total_value: { value } }] };
}

export function mediaBody(items, next = null) {
  return {
    data: items,
    paging: next ? { cursors: { after: next }, next: `https://graph.instagram.com/next?after=${next}` } : { cursors: {} },
  };
}

export function mediaItem(id, timestamp, extra = {}) {
  return {
    id,
    media_type: "IMAGE",
    media_product_type: "FEED",
    timestamp,
    permalink: `https://www.instagram.com/p/${id}/`,
    like_count: 10,
    comments_count: 2,
    ...extra,
  };
}

export function mediaInsightsBody(metrics, valueOf = () => 100) {
  return { data: metrics.map((metric) => ({ name: metric, period: "lifetime", values: [{ value: valueOf(metric) }] })) };
}

export function daysOfQuery(call) {
  const first = new Date(Number(call.query.since) * 1000).toISOString().slice(0, 10);
  const last = new Date(Number(call.query.until) * 1000).toISOString().slice(0, 10);
  const days = [];
  for (let day = first; day <= last; day = addDays(day, 1)) days.push(day);
  return days;
}

export function healthyRoute(call) {
  if (call.path === "/refresh_access_token") {
    return json({ access_token: REFRESHED, token_type: "bearer", expires_in: 5184000 });
  }
  if (call.path === "/v27.0/me") return json(profileBody());
  if (call.path === `/v27.0/${USER_ID}/insights`) {
    return json(seriesBody(call.query.metric, daysOfQuery(call)));
  }
  if (call.path === `/v27.0/${USER_ID}/media`) {
    return json(mediaBody([mediaItem("m1", "2026-11-16T10:00:00+0000"), mediaItem("m2", "2026-10-20T10:00:00+0000")]));
  }
  if (/^\/v27\.0\/m\d+\/insights$/.test(call.path)) {
    return json(mediaInsightsBody(call.query.metric.split(",")));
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
    assert.match(series.dimensions.project, /^[A-Za-z0-9_.-]+$/);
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

export function findSeries(snapshot, metric, account = "ridgeline") {
  return snapshot.series.find((series) => series.metric === metric && series.dimensions.account === account);
}

export const STATE_TOKEN = "IGAAstate-token-1234567890abcdef";

export function validState({ history = {}, insightsCache = {}, key = "ridgeline", seed = SEED, ageDays = 5, remainingDays = 40, token = STATE_TOKEN } = {}) {
  const day = 86400000;
  return seededState({
    [key]: {
      token,
      seedHash: sha(seed),
      obtainedAt: new Date(NOW.getTime() - ageDays * day).toISOString(),
      expiresAt: new Date(NOW.getTime() + remainingDays * day).toISOString(),
      expiryKnown: true,
      history,
      insightsCache,
    },
  });
}

export function withRoute(...overrides) {
  return (call, n) => {
    for (const override of overrides) {
      const response = override(call, n);
      if (response) return response;
    }
    return healthyRoute(call);
  };
}

export function insightsOnly(metric, handler) {
  return (call) => (call.path === `/v27.0/${USER_ID}/insights` && call.query.metric === metric ? handler(call) : undefined);
}
