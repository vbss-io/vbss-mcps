import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createClient } from "../src/client.js";
import { HEALTH_BUDGET_MS, MAX_CONCURRENCY, SNAPSHOT_BUDGET_MS } from "../src/deadline.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { registerTools } from "../src/tools.js";
import { githubFail, makeFakeServer, parseText, TOKEN } from "./helpers.js";
import { baseRoute, SCENARIO_NOW, SCENARIO_RANGE, SCENARIO_REPOS } from "./scenarios.js";

const BUDGET_NOTE = /^acme\/[a-z]+: time budget exhausted \(\d+ not collected\)$/;
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeGithub({ route = baseRoute, latencyMs = 0, hang = () => null } = {}) {
  const state = { inFlight: 0, peak: 0, calls: 0, aborted: 0, paths: [] };
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const call = { url: parsed, path: parsed.pathname, method: init.method, headers: init.headers, query: Object.fromEntries(parsed.searchParams) };
    state.calls += 1;
    state.paths.push(call.path);
    state.inFlight += 1;
    state.peak = Math.max(state.peak, state.inFlight);
    try {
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
      if (latencyMs > 0) await tick(latencyMs);
      return route(call);
    } finally {
      state.inFlight -= 1;
    }
  };
  return { state, fetchImpl };
}

function contextFor(fake, overrides = {}) {
  const sleeps = [];
  const client = createClient({
    token: TOKEN,
    fetchImpl: fake.fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => SCENARIO_NOW.getTime(),
  });
  const config = { token: TOKEN, repos: SCENARIO_REPOS, timeZone: "UTC", owner: "acme", accountProject: "platform", ...overrides };
  return { client, config, sleeps };
}

function noZeroWithoutValue(series) {
  for (const entry of series) {
    for (const point of entry.points) {
      assert.equal(point.value === null, point.completeness === "unknown", `${entry.metric} ${JSON.stringify(point)}`);
    }
  }
}

function pointsOf(snapshot, metric, repo) {
  return snapshot.series.filter((entry) => entry.metric === metric && entry.dimensions.repo === repo).flatMap((entry) => entry.points);
}

test("the budgets and the concurrency limit are the documented constants", () => {
  assert.equal(SNAPSHOT_BUDGET_MS, 90000);
  assert.equal(HEALTH_BUDGET_MS, 30000);
  assert.equal(MAX_CONCURRENCY, 4);
});

test("concurrency: in-flight requests never exceed the default limit of 4 and do overlap", async () => {
  const fake = fakeGithub({ latencyMs: 10 });
  const ctx = contextFor(fake);
  const snapshot = await collectSourceSnapshot(ctx, SCENARIO_RANGE, SCENARIO_NOW);
  assert.ok(fake.state.calls > 20, `calls ${fake.state.calls}`);
  assert.ok(fake.state.peak <= 4 && fake.state.peak >= 3, `peak ${fake.state.peak}`);
  assert.equal(fake.state.inFlight, 0);
  assert.equal(snapshot.notes.some((note) => /time budget/.test(note)), false);
  fake.state.peak = 0;
  await collectSourceHealth(ctx, SCENARIO_NOW);
  assert.ok(fake.state.peak <= 4 && fake.state.peak >= 2, `peak ${fake.state.peak}`);
});

test("concurrency: the limit can be lowered per call", async () => {
  const fake = fakeGithub({ latencyMs: 10 });
  await collectSourceSnapshot(contextFor(fake), SCENARIO_RANGE, SCENARIO_NOW, { concurrency: 2 });
  assert.equal(fake.state.peak, 2);
  fake.state.peak = 0;
  await collectSourceHealth(contextFor(fake), SCENARIO_NOW, { concurrency: 1 });
  assert.equal(fake.state.peak, 1);
});

test("a long Retry-After on one scope does not sleep, the values are unknown and the note is class-only", async () => {
  const route = (call) =>
    call.path === "/repos/acme/web/dependabot/alerts" ? githubFail(429, "bob@example.com leaked", { "retry-after": "50" }) : baseRoute(call);
  const fake = fakeGithub({ route });
  const ctx = contextFor(fake);
  const started = Date.now();
  const snapshot = await collectSourceSnapshot(ctx, SCENARIO_RANGE, SCENARIO_NOW, { budgetMs: 600 });
  assert.ok(Date.now() - started < 3000);
  assert.deepEqual(ctx.sleeps, []);
  const dependabot = snapshot.series.filter((entry) => entry.metric === "dependabot_open" && entry.dimensions.repo === "acme/web");
  assert.ok(dependabot.length >= 4);
  for (const entry of dependabot) assert.ok(entry.points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.ok(snapshot.notes.includes("acme/web: dependabot alerts unavailable: rate limited"));
  assert.doesNotMatch(JSON.stringify(snapshot), /bob@example|leaked/);
  noZeroWithoutValue(snapshot.series);
});

test("a hung request is aborted at the deadline, finished work is kept and the rest is unknown", async () => {
  const hang = (call) => (call.path === "/repos/acme/web/commits" || call.path === "/repos/acme/web/pulls" ? "signal" : null);
  const fake = fakeGithub({ hang });
  const ctx = contextFor(fake);
  const started = Date.now();
  const snapshot = await collectSourceSnapshot(ctx, SCENARIO_RANGE, SCENARIO_NOW, { budgetMs: 400 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 350 && elapsed < 3000, `elapsed ${elapsed}`);
  assert.equal(fake.state.aborted, 2);
  assert.equal(fake.state.inFlight, 0);
  for (const metric of ["commits_default_branch", "prs_merged"]) {
    assert.ok(pointsOf(snapshot, metric, "acme/web").every((point) => point.value === null && point.completeness === "unknown"), metric);
    assert.ok(pointsOf(snapshot, metric, "acme/api").some((point) => point.value !== null), metric);
  }
  assert.ok(pointsOf(snapshot, "issues_opened", "acme/web").some((point) => point.value !== null));
  assert.ok(pointsOf(snapshot, "workflow_runs", "acme/web").some((point) => point.value !== null));
  assert.deepEqual(snapshot.notes.filter((note) => /time budget exhausted/.test(note)), ["acme/web: time budget exhausted (2 not collected)"]);
  assert.match(snapshot.notes.find((note) => /time budget/.test(note)), BUDGET_NOTE);
  assert.equal(snapshot.notes.some((note) => /unavailable: time budget/.test(note) || /abort/i.test(note)), false);
  noZeroWithoutValue(snapshot.series);
});

test("work queued behind hung requests is abandoned as unknown with one note per repository", async () => {
  const hang = (call) => (call.path.endsWith("/commits") || call.path.endsWith("/pulls") ? "signal" : null);
  const fake = fakeGithub({ hang });
  const snapshot = await collectSourceSnapshot(contextFor(fake), SCENARIO_RANGE, SCENARIO_NOW, { budgetMs: 400 });
  assert.equal(fake.state.inFlight, 0);
  const budgetNotes = snapshot.notes.filter((note) => /time budget exhausted/.test(note));
  assert.equal(budgetNotes.length, SCENARIO_REPOS.length + 1);
  for (const note of budgetNotes.filter((item) => item.startsWith("acme/"))) assert.match(note, BUDGET_NOTE);
  noZeroWithoutValue(snapshot.series);
});

test("a request that ignores the signal still lets the call return on time with everything unknown", async () => {
  const fake = fakeGithub({ hang: () => "ignore" });
  const started = Date.now();
  const snapshot = await collectSourceSnapshot(contextFor(fake), SCENARIO_RANGE, SCENARIO_NOW, { budgetMs: 250 });
  assert.ok(Date.now() - started < 3000);
  assert.ok(snapshot.series.length > 0);
  for (const entry of snapshot.series) assert.ok(entry.points.every((point) => point.value === null && point.completeness === "unknown"), entry.metric);
  const budgetNotes = snapshot.notes.filter((note) => /time budget exhausted/.test(note));
  assert.equal(budgetNotes.length, SCENARIO_REPOS.length + 1);
  assert.ok(budgetNotes.some((note) => note.startsWith("actions_minutes: ")));
  noZeroWithoutValue(snapshot.series);
});

test("only the billing report abandoned leaves the minutes unknown with one account note", async () => {
  const hang = (call) => (call.path.endsWith("/settings/billing/usage") ? "signal" : null);
  const snapshot = await collectSourceSnapshot(contextFor(fakeGithub({ hang })), SCENARIO_RANGE, SCENARIO_NOW, { budgetMs: 300 });
  const minutes = snapshot.series.find((entry) => entry.metric === "actions_minutes");
  assert.ok(minutes.points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.equal(snapshot.notes.filter((note) => /^actions_minutes: time budget exhausted \(\d+ not collected\)$/.test(note)).length, 1);
  assert.ok(pointsOf(snapshot, "workflow_runs", "acme/web").some((point) => point.value !== null));
  noZeroWithoutValue(snapshot.series);
});

test("health: a hung token check ends in a failed, class-only document at the deadline", async () => {
  const fake = fakeGithub({ hang: (call) => (call.path === "/user" ? "signal" : null) });
  const started = Date.now();
  const health = await collectSourceHealth(contextFor(fake), SCENARIO_NOW, { budgetMs: 250 });
  assert.ok(Date.now() - started < 3000);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
  assert.equal(health.details["account.ok"], false);
  assert.equal(health.details["account.error"], "time budget exhausted");
  assert.equal(health.details["billing.actionsMinutes"], "skipped: time budget exhausted");
  for (const repo of SCENARIO_REPOS) {
    assert.equal(health.details[`repo.${repo.key}.error`], "skipped: time budget exhausted");
    assert.equal(health.details[`repo.${repo.key}.reachable`], null);
  }
  assert.deepEqual(health.problems, ["token verification failed: time budget exhausted"]);
  assert.equal(fake.state.inFlight, 0);
});

test("health: abandoned probes are reported as skipped with one note for the repository", async () => {
  const hang = (call) => (call.path === "/repos/acme/web/dependabot/alerts" || call.path === "/repos/acme/web/code-scanning/alerts" ? "signal" : null);
  const health = await collectSourceHealth(contextFor(fakeGithub({ hang })), SCENARIO_NOW, { budgetMs: 300 });
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "valid");
  assert.equal(health.details["repo.acme/web.reachable"], true);
  assert.equal(health.details["repo.acme/web.actions"], "available");
  assert.equal(health.details["repo.acme/web.dependabot"], "skipped: time budget exhausted");
  assert.equal(health.details["repo.acme/web.codeScanning"], "skipped: time budget exhausted");
  assert.equal(health.details["repo.acme/api.dependabot"], "available");
  assert.deepEqual(health.problems, ["acme/web/alpha: time budget exhausted (2 not collected)"]);
});

test("health: an abandoned repository check is unknown, not unreachable", async () => {
  const fake = fakeGithub({ hang: (call) => (call.path === "/repos/acme/api" ? "signal" : null) });
  const health = await collectSourceHealth(contextFor(fake), SCENARIO_NOW, { budgetMs: 300 });
  assert.equal(health.details["repo.acme/api.reachable"], null);
  assert.equal(health.details["repo.acme/api.error"], "time budget exhausted");
  assert.equal(health.details["repo.acme/web.reachable"], true);
  assert.ok(health.problems.includes("acme/api/beta: time budget exhausted (4 not collected)"));
  assert.equal(health.ok, false);
});

test("the tools reach the deadline path and stay stable across calls", async () => {
  const fake = fakeGithub({ hang: (call) => (call.path.endsWith("/commits") ? "signal" : null) });
  const ctx = contextFor(fake);
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => SCENARIO_NOW });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.ok, true);
  assert.equal(fake.state.inFlight, 0);
});

test("a call that finishes in time leaves no timer behind and the next call gets a fresh budget", async () => {
  const fake = fakeGithub();
  const ctx = contextFor(fake);
  await collectSourceSnapshot(ctx, SCENARIO_RANGE, SCENARIO_NOW, { budgetMs: 150 });
  await tick(250);
  const again = await collectSourceSnapshot(ctx, SCENARIO_RANGE, SCENARIO_NOW, { budgetMs: 150 });
  assert.equal(again.notes.some((note) => /time budget/.test(note)), false);
});

test("the process exits by itself after a deadline with hung requests, sleeps and queued work", async () => {
  const script = fileURLToPath(new URL("./exit-fixture.mjs", import.meta.url));
  const started = Date.now();
  const output = await new Promise((resolve, reject) => {
    execFile(process.execPath, [script], { timeout: 20000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
  assert.ok(Date.now() - started < 15000);
  const result = JSON.parse(output);
  assert.equal(result.snapshotBudgetNotes, 4);
  assert.equal(result.healthOk, false);
  assert.equal(result.sleepWokeUp, true);
});
