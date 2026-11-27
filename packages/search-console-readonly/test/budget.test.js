import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SCOPE } from "../src/config.js";
import { HEALTH_BUDGET_MS, MAX_CONCURRENCY, SNAPSHOT_BUDGET_MS } from "../src/deadline.js";
import { createTokenProvider, TOKEN_URL } from "../src/google-auth.js";
import { createGoogleClient } from "../src/http.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { jsonResponse, serviceAccountText, TEST_TOKEN } from "./helpers.js";
import { ACME, GLOBEX, SCENARIO_RANGE, SCENARIO_START, SCENARIOS, scenarioConfig } from "./scenarios.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const healthyApi = SCENARIOS.full.api;
const SITE_NOTE = /^(acme-site|globex-app) \((https:\/\/www\.acme\.test\/|sc-domain:globex\.test)\): time budget exhausted \(\d+ not collected\)$/;

function fakeSearchConsole({ api = healthyApi, latencyMs = 0, hang = () => null, config = scenarioConfig() } = {}) {
  const state = { inFlight: 0, peak: 0, calls: 0, aborted: 0, urls: [] };
  const sleeps = [];
  const now = () => new Date(SCENARIO_START);
  const fetchImpl = async (url, init) => {
    state.calls += 1;
    state.inFlight += 1;
    state.peak = Math.max(state.peak, state.inFlight);
    try {
      const call = url === TOKEN_URL ? { url, token: true } : { url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined };
      state.urls.push(url);
      const mode = hang(call);
      if (mode === "ignore") return await new Promise(() => {});
      if (mode === "signal") {
        await new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            "abort",
            () => {
              state.aborted += 1;
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            },
            { once: true }
          );
        });
      }
      if (mode === "slow") await tick(400);
      if (latencyMs > 0) await tick(latencyMs);
      if (call.token) return jsonResponse(200, { access_token: TEST_TOKEN, expires_in: 3600 });
      const value = await api(call);
      return value instanceof Response ? value : jsonResponse(200, value);
    } finally {
      state.inFlight -= 1;
    }
  };
  const sleep = async (ms) => {
    sleeps.push(ms);
  };
  const auth = createTokenProvider({
    credentialsPath: "/fake/service-account.json",
    scope: SCOPE,
    fetchImpl,
    now,
    sleep,
    readFile: () => serviceAccountText(),
  });
  const client = createGoogleClient({ auth, fetchImpl, sleep, now: () => now().getTime() });
  return { ctx: { config, auth, client, now }, state, sleeps };
}

function noZeroWithoutValue(series) {
  for (const entry of series) {
    for (const point of entry.points) {
      assert.equal(point.value === null, point.completeness === "unknown", `${entry.metric} ${JSON.stringify(point)}`);
    }
  }
}

function pointsOf(snapshot, metric, project, extra = {}) {
  return snapshot.series
    .filter((entry) => entry.metric === metric && entry.dimensions.project === project && Object.keys(entry.dimensions).length === Object.keys(extra).length + 1 && Object.entries(extra).every(([key, value]) => entry.dimensions[key] === value))
    .flatMap((entry) => entry.points);
}

const isHung = (point) => point.value === null && point.completeness === "unknown";

test("the budgets and the concurrency limit are the documented constants", () => {
  assert.equal(SNAPSHOT_BUDGET_MS, 90000);
  assert.equal(HEALTH_BUDGET_MS, 30000);
  assert.equal(MAX_CONCURRENCY, 4);
});

test("concurrency: in-flight requests never exceed the default limit of 4 and do overlap", async () => {
  const fake = fakeSearchConsole({ latencyMs: 10 });
  const snapshot = await collectSourceSnapshot(fake.ctx, SCENARIO_RANGE);
  assert.ok(fake.state.calls > 30,`calls ${fake.state.calls}`);
  assert.ok(fake.state.peak <= 4 && fake.state.peak >= 3, `peak ${fake.state.peak}`);
  assert.equal(fake.state.inFlight, 0);
  assert.equal(snapshot.notes.some((note) => /time budget/.test(note)), false);
  fake.state.peak = 0;
  await collectSourceHealth(fake.ctx);
  assert.ok(fake.state.peak <= 4 && fake.state.peak >= 2, `peak ${fake.state.peak}`);
  assert.equal(fake.state.inFlight, 0);
});

test("concurrency: the limit can be lowered per call", async () => {
  const fake = fakeSearchConsole({ latencyMs: 10 });
  await collectSourceSnapshot(fake.ctx, SCENARIO_RANGE, { concurrency: 2 });
  assert.equal(fake.state.peak, 2);
  fake.state.peak = 0;
  await collectSourceHealth(fake.ctx, { concurrency: 1 });
  assert.equal(fake.state.peak, 1);
});

test("a long Retry-After does not sleep: the value is unknown and the note is class-only", async () => {
  const api = (call) =>
    call.method === "POST" && call.url.includes("acme.test") && call.body.dimensions.length === 0 && call.body.startDate.startsWith("2026-10")
      ? jsonResponse(429, { error: { message: "bob@example.com leaked", status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "50" })
      : healthyApi(call);
  const fake = fakeSearchConsole({ api });
  const started = Date.now();
  const snapshot = await collectSourceSnapshot(fake.ctx, SCENARIO_RANGE, { budgetMs: 600 });
  assert.ok(Date.now() - started < 3000);
  assert.deepEqual(fake.sleeps, []);
  const clicks = pointsOf(snapshot, "clicks", "acme-site");
  assert.equal(clicks[1].value, null);
  assert.equal(clicks[1].completeness, "unknown");
  assert.ok(snapshot.notes.includes("acme-site (https://www.acme.test/): query for 2026-10 failed (429): rate limited (searchAnalytics)"));
  assert.doesNotMatch(JSON.stringify(snapshot), /bob@example|leaked/);
  noZeroWithoutValue(snapshot.series);
});

test("a Retry-After inside the budget is still honored", async () => {
  let rejected = 0;
  const api = (call) => {
    if (call.method === "POST" && call.body.dimensions.length === 0 && rejected < 1) {
      rejected += 1;
      return jsonResponse(429, { error: { status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "2" });
    }
    return healthyApi(call);
  };
  const fake = fakeSearchConsole({ api, config: scenarioConfig(SCENARIOS.monthlyOnly.env) });
  const snapshot = await collectSourceSnapshot(fake.ctx, SCENARIO_RANGE, { budgetMs: 30000 });
  assert.ok(fake.sleeps.includes(2000));
  assert.ok(pointsOf(snapshot, "clicks", "acme-site").every((point) => point.value !== null));
});

test("a hung request is aborted at the deadline, finished work is kept and the rest is unknown", async () => {
  const hang = (call) => (call.body?.dimensions?.join(",") === "date,device" && call.url.includes("acme.test") ? "signal" : null);
  const fake = fakeSearchConsole({ hang });
  const started = Date.now();
  const snapshot = await collectSourceSnapshot(fake.ctx, SCENARIO_RANGE, { budgetMs: 500 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 450 && elapsed < 3000, `elapsed ${elapsed}`);
  assert.equal(fake.state.aborted, 1);
  assert.equal(fake.state.inFlight, 0);
  assert.equal(pointsOf(snapshot, "clicks", "acme-site", { device: "MOBILE" }).length, 0);
  assert.ok(pointsOf(snapshot, "clicks", "globex-app", { device: "MOBILE" }).length > 0);
  assert.ok(pointsOf(snapshot, "clicks", "acme-site").every((point) => point.value !== null));
  assert.ok(pointsOf(snapshot, "clicks", "acme-site", { country: "usa" }).length > 0);
  assert.deepEqual(snapshot.notes.filter((note) => /time budget exhausted/.test(note)), ["acme-site (https://www.acme.test/): time budget exhausted (1 not collected)"]);
  assert.equal(snapshot.notes.some((note) => /abort/i.test(note) || /unavailable.*time budget/.test(note)), false);
  noZeroWithoutValue(snapshot.series);
});

test("requests that ignore the signal still let the call return on time with every value unknown", async () => {
  const fake = fakeSearchConsole({ hang: () => "ignore" });
  const started = Date.now();
  const snapshot = await collectSourceSnapshot(fake.ctx, SCENARIO_RANGE, { budgetMs: 250 });
  assert.ok(Date.now() - started < 3000);
  assert.equal(snapshot.series.length, 8);
  for (const entry of snapshot.series) assert.ok(entry.points.every(isHung), entry.metric);
  const budgetNotes = snapshot.notes.filter((note) => /time budget exhausted/.test(note));
  assert.deepEqual(budgetNotes.map((note) => note.split(" ")[0]).sort(), ["acme-site", "globex-app"]);
  for (const note of budgetNotes) assert.match(note, /\(3 not collected\)$/);
  noZeroWithoutValue(snapshot.series);
});

test("work queued behind hung requests is abandoned with one note per site", async () => {
  const hang = (call) => (call.body?.dimensions?.length > 0 ? "signal" : null);
  const fake = fakeSearchConsole({ hang });
  const snapshot = await collectSourceSnapshot(fake.ctx, SCENARIO_RANGE, { budgetMs: 500 });
  assert.equal(fake.state.inFlight, 0);
  const budgetNotes = snapshot.notes.filter((note) => /time budget exhausted/.test(note));
  assert.equal(budgetNotes.length, 2);
  for (const note of budgetNotes) assert.match(note, SITE_NOTE);
  assert.ok(pointsOf(snapshot, "clicks", "acme-site").every((point) => point.value !== null));
  noZeroWithoutValue(snapshot.series);
});

test("a hung sitemap list is abandoned without series or a failure note", async () => {
  const hang = (call) => (call.method === "GET" && call.url.includes("/sitemaps") && call.url.includes("acme.test") ? "signal" : null);
  const snapshot = await collectSourceSnapshot(fakeSearchConsole({ hang }).ctx, SCENARIO_RANGE, { budgetMs: 400 });
  assert.equal(snapshot.series.some((entry) => entry.metric.startsWith("sitemap_") && entry.dimensions.project === "acme-site"), false);
  assert.equal(snapshot.series.some((entry) => entry.metric.startsWith("sitemap_") && entry.dimensions.project === "globex-app"), true);
  assert.deepEqual(snapshot.notes.filter((note) => /time budget exhausted/.test(note)), [`acme-site (${ACME}): time budget exhausted (1 not collected)`]);
  assert.equal(snapshot.notes.some((note) => /sitemaps list failed/.test(note)), false);
});

test("health: a hung token exchange ends in a failed, class-only document at the deadline", async () => {
  const fake = fakeSearchConsole({ hang: (call) => (call.token ? "signal" : null) });
  const started = Date.now();
  const health = await collectSourceHealth(fake.ctx, { budgetMs: 250 });
  assert.ok(Date.now() - started < 3000);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
  assert.equal(health.details.tokenOk, false);
  assert.deepEqual(health.problems, ["token exchange failed: time budget exhausted"]);
  assert.equal(fake.state.aborted, 0);
});

test("a health deadline does not abort the token fetch another call is sharing", async () => {
  const fake = fakeSearchConsole({ hang: (call) => (call.token ? "slow" : null), config: scenarioConfig(SCENARIOS.monthlyOnly.env) });
  const [health, snapshot] = await Promise.all([
    collectSourceHealth(fake.ctx, { budgetMs: 200 }),
    collectSourceSnapshot(fake.ctx, SCENARIO_RANGE, { budgetMs: 10000 }),
  ]);
  assert.deepEqual(health.problems, ["token exchange failed: time budget exhausted"]);
  assert.equal(snapshot.notes.some((note) => /time budget/.test(note)), false);
  assert.equal(fake.state.urls.filter((url) => url === "https://oauth2.googleapis.com/token").length, 1);
  assert.ok(pointsOf(snapshot, "clicks", "acme-site").every((point) => point.value !== null));
  noZeroWithoutValue(snapshot.series);
});

test("health: a hung site lookup is unknown, not a failure, with one note for the site", async () => {
  const hang = (call) => (call.method === "GET" && call.url.endsWith("sites/https%3A%2F%2Fwww.acme.test%2F") ? "signal" : null);
  const health = await collectSourceHealth(fakeSearchConsole({ hang }).ctx, { budgetMs: 300 });
  assert.equal(health.ok, false);
  assert.equal(health.details["acme-site.reportOk"], null);
  assert.equal(health.details["acme-site.errorStatus"], null);
  assert.equal(health.details["acme-site.error"], "time budget exhausted");
  assert.equal(health.details["globex-app.reportOk"], true);
  assert.deepEqual(health.problems, [`acme-site (${ACME}): time budget exhausted (4 not collected)`]);
});

test("health: a hung search query is unknown and counts the probes behind it", async () => {
  const hang = (call) => (call.method === "POST" && call.url.includes("acme.test") && call.body.dimensions[0] === "date" ? "signal" : null);
  const health = await collectSourceHealth(fakeSearchConsole({ hang }).ctx, { budgetMs: 300 });
  assert.equal(health.details["acme-site.reportOk"], null);
  assert.deepEqual(health.problems, [`acme-site (${ACME}): time budget exhausted (3 not collected)`]);
});

test("health: abandoned probes are reported as skipped with one note for the site", async () => {
  const hang = (call) => (call.method === "GET" && call.url.includes("/sitemaps") && call.url.includes("globex") ? "signal" : call.url.includes("urlInspection") && call.body.inspectionUrl.includes("globex") ? "signal" : null);
  const health = await collectSourceHealth(fakeSearchConsole({ hang }).ctx, { budgetMs: 300 });
  assert.equal(health.ok, false);
  assert.equal(health.details["globex-app.reportOk"], true);
  assert.equal(health.details["globex-app.sitemaps"], "skipped: time budget exhausted");
  assert.equal(health.details["globex-app.urlInspection"], "skipped: time budget exhausted");
  assert.equal(health.details["acme-site.sitemaps"], "available");
  assert.equal(health.details["acme-site.urlInspection"], "available");
  assert.deepEqual(health.problems, [`globex-app (${GLOBEX}): time budget exhausted (2 not collected)`]);
});

test("an abandoned url inspection is never remembered as a failed result", async () => {
  const dir = fs.mkdtempSync(path.join(HERE, ".tmp-budget-"));
  try {
    const config = scenarioConfig({ GSC_SNAPSHOT_FEATURES: "none", GSC_TYPES: "", GSC_PAGE_GROUPS: "", GSC_BRAND_REGEX_ACME_SITE: "", GSC_INSPECT_URLS: `${ACME}a|${ACME}b` });
    config.stateDir = dir;
    const hang = (call) => (call.url?.includes("urlInspection") ? "signal" : null);
    const fake = fakeSearchConsole({ hang, config });
    const snapshot = await collectSourceSnapshot(fake.ctx, SCENARIO_RANGE, { budgetMs: 500 });
    assert.ok(pointsOf(snapshot, "inspected_urls", "acme-site").every(isHung));
    assert.deepEqual(snapshot.notes.filter((note) => /time budget exhausted/.test(note)), [`acme-site (${ACME}): time budget exhausted (1 not collected)`]);
    assert.equal(snapshot.notes.some((note) => /call budget reached|returned no index status/.test(note)), false);
    const written = fs.readdirSync(dir, { recursive: true }).filter((name) => /result-/.test(String(name)));
    assert.deepEqual(written, []);
    const retry = fakeSearchConsole({ config });
    const second = await collectSourceSnapshot(retry.ctx, SCENARIO_RANGE);
    assert.equal(pointsOf(second, "inspected_urls", "acme-site")[0].value, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a call that finishes in time leaves no timer behind and the next call gets a fresh budget", async () => {
  const fake = fakeSearchConsole({ config: scenarioConfig(SCENARIOS.monthlyOnly.env) });
  await collectSourceSnapshot(fake.ctx, SCENARIO_RANGE, { budgetMs: 150 });
  await tick(250);
  const again = await collectSourceSnapshot(fake.ctx, SCENARIO_RANGE, { budgetMs: 150 });
  assert.equal(again.notes.some((note) => /time budget/.test(note)), false);
});

test("the process exits by itself after a deadline with hung requests and sleeps", async () => {
  const script = fileURLToPath(new URL("./exit-fixture.mjs", import.meta.url));
  const started = Date.now();
  const output = await new Promise((resolve, reject) => {
    execFile(process.execPath, [script], { timeout: 20000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
  assert.ok(Date.now() - started < 15000);
  const result = JSON.parse(output);
  assert.equal(result.snapshotBudgetNotes, 2);
  assert.equal(result.healthOk, false);
  assert.equal(result.sleepWokeUp, true);
});
