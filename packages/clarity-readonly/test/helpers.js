import assert from "node:assert/strict";
import { createClient } from "../src/client.js";
import { createService } from "../src/insights.js";
import { createStore } from "../src/store.js";

export const TOKEN_A = "clr-token-alpha-1234567890";
export const TOKEN_B = "clr-token-beta-0987654321";
export const STATE_FILE = "/state/clarity.json";
export const START = "2026-11-18T12:00:00Z";
export const PROJECTS = [
  { key: "indigo", project: "alpha", token: TOKEN_A },
  { key: "ridge-line", project: "beta", token: TOKEN_B },
];

export function makeConfig(overrides = {}) {
  return {
    projects: PROJECTS,
    stateFile: STATE_FILE,
    timezone: "UTC",
    dailyBudget: 6,
    tokens: [TOKEN_A, TOKEN_B],
    ...overrides,
  };
}

export function makeClock(iso = START) {
  let current = new Date(iso);
  return {
    now: () => new Date(current),
    set(value) {
      current = new Date(value);
    },
    advanceHours(hours) {
      current = new Date(current.getTime() + hours * 3600000);
    },
  };
}

function fsError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

export function makeFs(initial = {}, { dirs = ["/", "/state"] } = {}) {
  const files = new Map(Object.entries(initial));
  const directories = new Set(dirs);
  const mtimes = new Map();
  const operations = [];
  const fs = {
    files,
    dirs: directories,
    mtimes,
    operations,
    async readFile(file) {
      if (!files.has(file)) throw fsError("ENOENT");
      return files.get(file);
    },
    async writeFile(file, content) {
      operations.push(["write", file]);
      files.set(file, content);
    },
    async rename(from, to) {
      operations.push(["rename", from, to]);
      if (!files.has(from)) throw fsError("ENOENT");
      files.set(to, files.get(from));
      files.delete(from);
    },
    async mkdir(dir, options) {
      operations.push(["mkdir", dir, options?.recursive === true]);
      if (options?.recursive) {
        let current = dir;
        while (current !== "/" && current !== ".") {
          directories.add(current);
          current = current.slice(0, current.lastIndexOf("/")) || "/";
        }
        return;
      }
      if (directories.has(dir)) throw fsError("EEXIST");
      const parent = dir.slice(0, dir.lastIndexOf("/")) || "/";
      if (!directories.has(parent)) throw fsError("ENOENT");
      directories.add(dir);
    },
    async stat(target) {
      if (directories.has(target)) return { mtimeMs: 0 };
      if (files.has(target)) return { mtimeMs: mtimes.get(target) ?? 0 };
      throw fsError("ENOENT");
    },
    async open(file, flag) {
      operations.push(["open", file, flag]);
      if (flag === "wx" && files.has(file)) throw fsError("EEXIST");
      files.set(file, "");
      return {
        async writeFile(content) {
          files.set(file, content);
        },
        async close() {},
      };
    },
    async unlink(file) {
      operations.push(["unlink", file]);
      if (!files.has(file)) throw fsError("ENOENT");
      files.delete(file);
    },
  };
  return fs;
}

export function json(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

export function totalsPayload(overrides = {}) {
  return [
    {
      metricName: "Traffic",
      information: [
        { totalSessionCount: "1200", totalBotSessionCount: "100", distinctUserCount: "900", PagesPerSessionPercentage: 1.75, ...overrides.traffic },
      ],
    },
    { metricName: "ScrollDepth", information: [{ averageScrollDepth: 55.5 }] },
    { metricName: "EngagementTime", information: [{ totalTime: "40", activeTime: "20" }] },
    { metricName: "DeadClickCount", information: [{ sessionsCount: "10", sessionsWithMetricPercentage: 0.83, subTotal: "12" }] },
    { metricName: "RageClickCount", information: [{ sessionsCount: "5", sessionsWithMetricPercentage: 0.4, subTotal: "7" }] },
    { metricName: "QuickbackClick", information: [{ sessionsCount: "4", sessionsWithMetricPercentage: 0.3, subTotal: "6" }] },
    { metricName: "ExcessiveScroll", information: [{ sessionsCount: "3", sessionsWithMetricPercentage: 0.2, subTotal: "3" }] },
    { metricName: "ScriptErrorCount", information: [{ sessionsCount: "2", sessionsWithMetricPercentage: 0.1, subTotal: "9" }] },
    { metricName: "ErrorClickCount", information: [{ sessionsCount: "1", sessionsWithMetricPercentage: 0.05, subTotal: "2" }] },
    { metricName: "PopularPages", information: [{ url: "https://example.test/pricing?utm=1#top", visitsCount: "321", pageTitle: "Jane Doe account" }] },
  ];
}

export function devicePayload() {
  return [
    {
      metricName: "Traffic",
      information: [
        { totalSessionCount: "700", totalBotSessionCount: "50", distinctUserCount: "500", PagesPerSessionPercentage: 1.5, Device: "PC" },
        { totalSessionCount: "450", totalBotSessionCount: "40", distinctUserCount: "400", PagesPerSessionPercentage: 2, Device: "Mobile" },
        { totalSessionCount: "50", totalBotSessionCount: "10", distinctUserCount: "40", PagesPerSessionPercentage: 1, Device: "Tablet" },
      ],
    },
  ];
}

export function defaultRoute(call) {
  if (call.query.dimension1 === "Device") return json(devicePayload());
  return json(totalsPayload());
}

export function makeFetch(route = defaultRoute) {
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

export function makeContext({ route = defaultRoute, config = makeConfig(), fs = makeFs(), clock = makeClock(), pid = 1 } = {}) {
  const { fetchImpl, calls } = makeFetch(route);
  const clients = Object.fromEntries(config.projects.map((entry) => [entry.key, createClient({ token: entry.token, fetchImpl })]));
  const sleep = async (ms) => {
    clock.advanceHours(ms / 3600000);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const store = createStore({ file: config.stateFile, fs, now: clock.now, sleep, pid });
  const service = createService({ config, store, clients, now: clock.now });
  return { config, fs, clock, calls, service, store, clients };
}

export function savedState(fs, file = STATE_FILE) {
  return JSON.parse(fs.files.get(file));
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
}

export function assertSnapshotShape(snapshot) {
  assert.equal(snapshot.contractVersion, 1);
  assert.match(snapshot.revision, /^[0-9a-f]{64}$/);
  assertIso(snapshot.period.from);
  assertIso(snapshot.period.to);
  assertIso(snapshot.generatedAt);
  assert.ok(Array.isArray(snapshot.notes));
  for (const series of snapshot.series) {
    assert.equal(typeof series.metric, "string");
    assert.equal(typeof series.unit, "string");
    assert.match(series.dimensions.project, /^[A-Za-z0-9_.-]+$/);
    assert.ok(series.points.length > 0);
    for (const point of series.points) {
      assert.match(point.from, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(point.value === null || typeof point.value === "number");
      assert.ok(["complete", "partial", "unknown"].includes(point.completeness));
      if (point.value === null) assert.equal(point.completeness, "unknown");
    }
  }
}
