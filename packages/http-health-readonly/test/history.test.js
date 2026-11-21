import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHistory, MAX_HISTORY_DAYS, rollupDay, summarizeCheck } from "../src/history.js";
import { createStore } from "../src/store.js";
import fsPromises from "node:fs/promises";
import { makeClock, makeStack, okProbe, tempBase } from "./helpers.js";

function check(at, extra = {}) {
  return { target: "api", project: "proj-a", at, status: 200, latencyMs: 100, ok: true, errorClass: null, tlsExpiresAt: null, tlsDaysToExpiry: null, ...extra };
}

test("rollupDay computes uptime, nearest-rank percentiles, failures and the minimum TLS days", () => {
  const rollup = rollupDay([
    check("2026-11-18T01:00:00Z", { latencyMs: 100, tlsDaysToExpiry: 40 }),
    check("2026-11-18T02:00:00Z", { latencyMs: 300, tlsDaysToExpiry: 39 }),
    check("2026-11-18T03:00:00Z", { latencyMs: 200 }),
    check("2026-11-18T04:00:00Z", { ok: false, status: null, latencyMs: null, errorClass: "timeout" }),
  ]);
  assert.deepEqual(rollup, {
    checks: 4,
    uptime_pct: 75,
    latency_p50_ms: 200,
    latency_p95_ms: 300,
    failures: 1,
    tls_days_to_expiry: 39,
  });
});

test("rollupDay leaves latency and TLS null when no check carried them and rounds uptime to 2 decimals", () => {
  const rollup = rollupDay([
    check("2026-11-18T01:00:00Z", { ok: false, status: null, latencyMs: null, errorClass: "dns" }),
    check("2026-11-18T02:00:00Z", { ok: false, status: null, latencyMs: null, errorClass: "dns" }),
    check("2026-11-18T03:00:00Z", { ok: false, status: null, latencyMs: null, errorClass: "dns" }),
  ]);
  assert.equal(rollup.uptime_pct, 0);
  assert.equal(rollup.latency_p50_ms, null);
  assert.equal(rollup.latency_p95_ms, null);
  assert.equal(rollup.tls_days_to_expiry, null);
  const third = rollupDay([check("2026-11-18T01:00:00Z"), check("2026-11-18T02:00:00Z", { ok: false }), check("2026-11-18T03:00:00Z", { ok: false })]);
  assert.equal(third.uptime_pct, 33.33);
});

test("summarizeCheck keeps only the public fields", () => {
  assert.deepEqual(summarizeCheck({ ...check("2026-11-18T01:00:00Z"), url: "https://secret", target: "api" }), {
    at: "2026-11-18T01:00:00Z",
    status: 200,
    latencyMs: 100,
    ok: true,
    errorClass: null,
    tlsDaysToExpiry: null,
  });
  assert.deepEqual(summarizeCheck({ at: "x" }), { at: "x", status: null, latencyMs: null, ok: false, errorClass: null, tlsDaysToExpiry: null });
});

test("each check is its own file under checks/<name>/<utc day>/ and reads back in order", async () => {
  const temp = tempBase("hist-layout");
  try {
    const stack = makeStack({ dir: temp.dir, probe: okProbe(), pid: 777, random: () => "abcd1234" });
    await stack.history.record(check("2026-11-18T10:00:00.000Z"));
    await stack.history.record(check("2026-11-18T09:00:00.000Z"));
    await stack.history.record(check("2026-11-19T00:30:00.000Z"));
    const names = fs.readdirSync(path.join(temp.dir, "checks", "api", "2026-11-18")).sort();
    assert.deepEqual(names, ["2026-11-18T09-00-00.000Z-777-abcd1234.json", "2026-11-18T10-00-00.000Z-777-abcd1234.json"]);
    assert.equal(fs.readdirSync(path.join(temp.dir, "checks", "api", "2026-11-19")).length, 1);
    const all = await stack.history.readRange("api", Date.parse("2026-11-18T00:00:00Z"), Date.parse("2026-11-20T00:00:00Z"));
    assert.deepEqual(all.map((item) => item.at), ["2026-11-18T09:00:00.000Z", "2026-11-18T10:00:00.000Z", "2026-11-19T00:30:00.000Z"]);
    const narrow = await stack.history.readRange("api", Date.parse("2026-11-18T09:30:00Z"), Date.parse("2026-11-19T00:30:00Z"));
    assert.deepEqual(narrow.map((item) => item.at), ["2026-11-18T10:00:00.000Z"]);
    assert.deepEqual(await stack.history.readRange("other", Date.parse("2026-11-18T00:00:00Z"), Date.parse("2026-11-20T00:00:00Z")), []);
  } finally {
    temp.cleanup();
  }
});

test("a name collision retries with a new suffix and gives up after five attempts", async () => {
  const temp = tempBase("hist-collide");
  try {
    const suffixes = ["aa", "aa", "bb", "cc", "cc", "cc", "cc", "cc"];
    const stack = makeStack({ dir: temp.dir, probe: okProbe(), pid: 1, random: () => (suffixes.length > 0 ? suffixes.shift() : "cc") });
    await stack.history.record(check("2026-11-18T10:00:00.000Z"));
    await stack.history.record(check("2026-11-18T10:00:00.000Z"));
    assert.equal(fs.readdirSync(path.join(temp.dir, "checks", "api", "2026-11-18")).length, 2);
    await stack.history.record(check("2026-11-18T10:00:00.000Z"));
    await assert.rejects(stack.history.record(check("2026-11-18T10:00:00.000Z")), /name collisions/);
  } finally {
    temp.cleanup();
  }
});

test("corrupt, partial and foreign files are skipped on read", async () => {
  const temp = tempBase("hist-corrupt");
  try {
    const stack = makeStack({ dir: temp.dir, probe: okProbe() });
    await stack.history.record(check("2026-11-18T10:00:00.000Z"));
    const dir = path.join(temp.dir, "checks", "api", "2026-11-18");
    fs.writeFileSync(path.join(dir, "2026-11-18T11-00-00.000Z-1-aa.json"), "");
    fs.writeFileSync(path.join(dir, "2026-11-18T11-30-00.000Z-1-bb.json"), '{"at":"nope"}');
    fs.writeFileSync(path.join(dir, "2026-11-18T11-45-00.000Z-1-cc.json"), "null");
    fs.writeFileSync(path.join(dir, "notes.txt"), "ignored");
    const found = await stack.history.readRange("api", Date.parse("2026-11-18T00:00:00Z"), Date.parse("2026-11-19T00:00:00Z"));
    assert.equal(found.length, 1);
  } finally {
    temp.cleanup();
  }
});

test("lastCheck looks at today and yesterday (UTC) and returns the newest", async () => {
  const temp = tempBase("hist-last");
  try {
    const clock = makeClock(Date.parse("2026-11-18T12:00:00Z"));
    const stack = makeStack({ dir: temp.dir, probe: okProbe(), clock });
    assert.equal(await stack.history.lastCheck("api"), null);
    await stack.history.record(check("2026-11-16T23:00:00.000Z"));
    assert.equal(await stack.history.lastCheck("api"), null);
    await stack.history.record(check("2026-11-17T23:00:00.000Z"));
    assert.equal((await stack.history.lastCheck("api")).at, "2026-11-17T23:00:00.000Z");
    await stack.history.record(check("2026-11-18T08:00:00.000Z"));
    await stack.history.record(check("2026-11-18T07:00:00.000Z"));
    assert.equal((await stack.history.lastCheck("api")).at, "2026-11-18T08:00:00.000Z");
  } finally {
    temp.cleanup();
  }
});

test("byLocalDay groups checks by the configured timezone", () => {
  const history = createHistory({ store: {}, timezone: "America/Sao_Paulo" });
  const groups = history.byLocalDay([check("2026-11-18T02:30:00Z"), check("2026-11-18T03:30:00Z"), check("2026-11-18T04:30:00Z")]);
  assert.deepEqual([...groups.keys()], ["2026-11-17", "2026-11-18"]);
  assert.equal(groups.get("2026-11-18").length, 2);
});

test("old day folders are pruned once, recent ones and foreign names are kept", async () => {
  const temp = tempBase("hist-prune");
  try {
    const clock = makeClock(Date.parse("2026-11-18T12:00:00Z"));
    fs.mkdirSync(temp.dir, { recursive: true });
    const old = path.join(temp.dir, "checks", "api", "2024-01-01");
    const recent = path.join(temp.dir, "checks", "api", "2026-10-01");
    const foreign = path.join(temp.dir, "checks", "api", "keep-me");
    for (const dir of [old, recent, foreign]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(old, "x.json"), "{}");
    const stack = makeStack({ dir: temp.dir, probe: okProbe(), clock });
    await stack.history.record(check("2026-11-18T10:00:00.000Z"));
    assert.ok(!fs.existsSync(old));
    assert.ok(fs.existsSync(recent));
    assert.ok(fs.existsSync(foreign));
    assert.ok(MAX_HISTORY_DAYS >= 365);
  } finally {
    temp.cleanup();
  }
});

test("a pruning failure never blocks recording", async () => {
  const temp = tempBase("hist-prune-fail");
  try {
    fs.mkdirSync(temp.dir, { recursive: true });
    const real = createStore({ dir: temp.dir, fs: fsPromises });
    const store = { ...real, list: async () => { throw new Error("boom"); } };
    const history = createHistory({ store, timezone: "UTC", now: () => new Date("2026-11-18T12:00:00Z") });
    await history.record(check("2026-11-18T10:00:00.000Z"));
    assert.equal(fs.readdirSync(path.join(temp.dir, "checks", "api", "2026-11-18")).length, 1);
  } finally {
    temp.cleanup();
  }
});

test("a failed initialisation is retried and the root parent must exist", async () => {
  const temp = tempBase("hist-init");
  try {
    const dir = path.join(temp.base, "missing", "state");
    const store = createStore({ dir, fs: fsPromises });
    const history = createHistory({ store, timezone: "UTC" });
    await assert.rejects(history.init(), /parent .* does not exist either/);
    fs.mkdirSync(path.join(temp.base, "missing"));
    await history.init();
    assert.ok(fs.existsSync(dir));
  } finally {
    temp.cleanup();
  }
});

test("the default clock, pid and suffix generator produce distinct file names", async () => {
  const temp = tempBase("hist-defaults");
  try {
    fs.mkdirSync(temp.dir, { recursive: true });
    const history = createHistory({ store: createStore({ dir: temp.dir, fs: fsPromises }), timezone: "UTC" });
    const at = new Date().toISOString();
    await Promise.all(Array.from({ length: 20 }, () => history.record(check(at))));
    const names = fs.readdirSync(path.join(temp.dir, "checks", "api", at.slice(0, 10)));
    assert.equal(new Set(names).size, 20);
    assert.ok(names.every((name) => name.includes(`-${process.pid}-`)));
    assert.equal(await history.lastCheck("api") !== null, true);
  } finally {
    temp.cleanup();
  }
});
