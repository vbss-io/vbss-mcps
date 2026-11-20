import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { createClient } from "../src/client.js";
import { createStore } from "../src/store.js";
import { createTokenManager } from "../src/token.js";
import { addDays } from "../src/util.js";

export const SEED = "IGAAseed-token-1234567890abcdef";
export const SEED_B = "IGAAseed-token-b-1234567890abcdef";
export const REFRESHED = "IGAArefreshed-token-1234567890abcdef";
export const STATE_TOKEN = "IGAAstate-token-1234567890abcdef";
export const NOW = new Date("2026-11-18T12:00:00Z");
export const STATE_DIR = path.resolve("/ig-test/state");
export const STATE_FILE = path.resolve("/ig-test/state.json");
export const USER_ID = "17841400000000001";
export const ACCOUNTS = [
  { key: "ridgeline", project: "proj-retro", envName: "INSTAGRAM_RIDGELINE_TOKEN", seedToken: SEED },
];
export const TWO_ACCOUNTS = [
  ...ACCOUNTS,
  { key: "indigo", project: "proj-indigo", envName: "INSTAGRAM_INDIGO_TOKEN", seedToken: SEED_B },
];

const DAY_MS = 86400000;

export function at(...parts) {
  return path.join(STATE_DIR, ...parts);
}

export function sha(value) {
  return createHash("sha256").update(value).digest("hex");
}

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

export function makeFs(initial = {}, { files = new Map(), dirs = new Set(), clock = { now: NOW } } = {}) {
  for (const [key, value] of Object.entries(initial)) files.set(key, value);
  const mtimes = new Map();
  const ops = [];
  const queued = new Map();
  const stamp = (target) => mtimes.set(target, clock.now.getTime());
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
      return { mtimeMs: mtimes.get(target) ?? clock.now.getTime() };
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

export function makeContext(
  route,
  { accounts = ACCOUNTS, files = {}, timezone = "UTC", now = NOW, sharedFiles, sharedDirs, clock = { now }, store: storeOptions = {}, legacyStateFile = null } = {}
) {
  const { fetchImpl, calls } = makeFetch(route);
  const fs = makeFs(files, { files: sharedFiles ?? new Map(), dirs: sharedDirs ?? new Set(), clock });
  const delays = [];
  const sleep = async (ms) => {
    delays.push(ms);
  };
  const client = createClient({ fetchImpl, version: "v27.0", sleep });
  const store = createStore({
    dir: STATE_DIR,
    legacyFile: legacyStateFile,
    fs,
    sleep: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
    now: () => clock.now.getTime(),
    ...storeOptions,
  });
  const tokens = createTokenManager({ store, client, now: () => clock.now });
  const config = { accounts, stateDir: STATE_DIR, legacyStateFile, timezone, apiVersion: "v27.0" };
  return { client, config, store, tokens, fs, calls, delays, clock };
}

export function viewOf(ctx, key = "ridgeline") {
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
    .sort((a, b) => a.seq - b.seq);
  const view = {
    tokens,
    current: tokens.at(-1) ?? null,
    invalid: under("invalid", key).map(([name]) => Number(name)).sort((a, b) => a - b),
    seeds: under("seeds", key).map(([name]) => name),
    refresh: under("refresh", key).map(([name]) => name).sort(),
    history: {},
    daily: {},
    media: {},
    flags: under("flags", key).map(([name]) => name.replace(/\.json$/, "")),
  };
  for (const [name, raw] of under("history", key)) if (name.endsWith(".json")) view.history[name.slice(0, -5)] = parse(raw);
  for (const [name, raw] of under("cache", key, "daily")) {
    const match = /^(\d{4}-\d{2}-\d{2})\.(.+)\.json$/.exec(name);
    if (match) view.daily[match[1]] = { ...(view.daily[match[1]] ?? {}), [match[2]]: parse(raw)?.value };
  }
  for (const [name, raw] of under("cache", key, "media")) view.media[name.slice(0, -5)] = parse(raw);
  return view;
}

export function tokenFile({ key = "ridgeline", seq = 1, token = STATE_TOKEN, ageMs = 5 * DAY_MS, remainingMs = 40 * DAY_MS, source = "refresh", fromSeq = null, now = NOW } = {}) {
  return {
    [at("tokens", key, `${String(seq).padStart(6, "0")}.json`)]: JSON.stringify({
      tokenHash: sha(token),
      token,
      obtainedAt: new Date(now.getTime() - ageMs).toISOString(),
      expiresAt: remainingMs === null ? null : new Date(now.getTime() + remainingMs).toISOString(),
      source,
      fromSeq,
    }),
  };
}

export function seedMarker({ key = "ridgeline", seed = SEED, seq = 1 } = {}) {
  return { [at("seeds", key, sha(seed))]: JSON.stringify({ at: NOW.toISOString(), seq }) };
}

export function validState({ history = {}, daily = {}, media = {}, key = "ridgeline", seed = SEED, ageDays = 5, remainingDays = 40, token = STATE_TOKEN } = {}) {
  const files = {
    ...tokenFile({ key, token, ageMs: ageDays * DAY_MS, remainingMs: remainingDays === null ? null : remainingDays * DAY_MS }),
    ...seedMarker({ key, seed }),
  };
  for (const [day, row] of Object.entries(history)) files[at("history", key, `${day}.json`)] = JSON.stringify(row);
  for (const [day, row] of Object.entries(daily)) {
    for (const [metric, value] of Object.entries(row)) files[at("cache", key, "daily", `${day}.${metric}.json`)] = JSON.stringify({ value });
  }
  for (const [id, row] of Object.entries(media)) files[at("cache", key, "media", `${id}.json`)] = JSON.stringify(row);
  return files;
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
