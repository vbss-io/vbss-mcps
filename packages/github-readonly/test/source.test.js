import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_CONCURRENCY } from "../src/deadline.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import {
  NOW,
  REPOS,
  assertHealthShape,
  assertNoPii,
  assertSnapshotShape,
  commit,
  dependabotAlert,
  githubFail,
  healthyRoute,
  issue,
  json,
  linkHeader,
  makeContext,
  pull,
  run,
  scanningAlert,
  seriesOf,
} from "./helpers.js";
import { parseSourceHealth, parseSourceSnapshot } from "./hub-contract.js";

function runsFor(call) {
  const created = call.query.created ?? "";
  if (created.startsWith("2026-10-01")) {
    return [
      run("2026-10-02T10:00:00Z", "success", { seconds: 60 }),
      run("2026-10-03T10:00:00Z", "success", { seconds: 120 }),
      run("2026-10-04T10:00:00Z", "failure", { seconds: 30 }),
      run("2026-10-05T10:00:00Z", "cancelled", { name: "Deploy", seconds: 10 }),
    ];
  }
  if (created.startsWith("2026-11-01")) {
    return [run("2026-11-02T10:00:00Z", "success", { seconds: 90 }), run("2026-11-03T10:00:00Z", null, { status: "in_progress" })];
  }
  return [];
}

function dataRoute(overrides = {}) {
  return (call, index) => {
    const key = Object.keys(overrides).find((name) => call.path.endsWith(`/${name}`));
    const handler = key === undefined ? undefined : overrides[key];
    if (handler) {
      const result = handler(call, index);
      if (result !== undefined) return result;
    }
    const { path } = call;
    if (path.endsWith("/actions/runs")) {
      const runs = runsFor(call);
      return json({ total_count: runs.length, workflow_runs: runs });
    }
    if (path.endsWith("/commits")) {
      return json([commit("2026-10-02T10:00:00Z"), commit("2026-10-20T10:00:00Z"), commit("2026-11-05T10:00:00Z")]);
    }
    if (path.endsWith("/pulls")) {
      return json([pull("2026-11-04T10:00:00Z", "2026-11-06T10:00:00Z"), pull("2026-10-04T10:00:00Z", "2026-10-06T10:00:00Z"), pull("2026-11-10T10:00:00Z")]);
    }
    if (path.endsWith("/issues")) {
      return json([issue("2026-11-02T10:00:00Z", "2026-11-03T10:00:00Z"), issue("2026-10-02T10:00:00Z"), issue("2026-11-02T10:00:00Z", null, { isPull: true })]);
    }
    if (path.endsWith("/dependabot/alerts")) return json([dependabotAlert("high"), dependabotAlert("high"), dependabotAlert("critical")]);
    if (path.endsWith("/code-scanning/alerts")) return json([scanningAlert("low")]);
    return healthyRoute(call);
  };
}

const RANGE = { from: "2026-10-01", to: "2026-11-18" };

test("health is ok with expiry from the token header and per repo availability", async () => {
  const ctx = makeContext(healthyRoute);
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.equal(health.credential.state, "valid");
  assert.equal(health.credential.expiresAt, "2027-06-01T00:00:00.000Z");
  assert.equal(health.latestDataAt, "2026-11-17T10:00:00Z");
  assert.equal(health.details["repo.acme/web.actions"], "available");
  assert.equal(health.details["repo.acme/web.defaultBranch"], "main");
  assert.equal(health.details["billing.actionsMinutes"], "disabled: GITHUB_OWNER not set");
  assert.equal(health.details["rateLimit.remaining"], 4990);
  assert.deepEqual(health.problems, []);
  assertNoPii(health);
});

test("health reports expiring and expired tokens by header date", async () => {
  const route = (date) => (call) => {
    if (call.path === "/user") return json({}, { headers: { "github-authentication-token-expiration": date } });
    return healthyRoute(call);
  };
  const soon = await collectSourceHealth(makeContext(route("2026-11-25 00:00:00 UTC"), { repos: [REPOS[0]] }), NOW);
  assert.equal(soon.credential.state, "expiring");
  const past = await collectSourceHealth(makeContext(route("2026-11-01 00:00:00 UTC"), { repos: [REPOS[0]] }), NOW);
  assert.equal(past.credential.state, "expired");
  assertHealthShape(past);
});

test("health without an expiry header is valid with unknown expiry", async () => {
  const route = (call) => (call.path === "/user" ? json({}) : healthyRoute(call));
  const health = await collectSourceHealth(makeContext(route, { repos: [REPOS[0]] }), NOW);
  assert.equal(health.credential.state, "valid");
  assert.equal(health.credential.expiresAt, null);
  assert.equal(health.details["token.expiryKnown"], false);
  assert.equal(health.details["rateLimit.remaining"], null);
});

test("health with a rejected token is expired and skips repositories", async () => {
  const ctx = makeContext(() => githubFail(401, "Bad credentials"));
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "expired");
  assert.equal(health.details["repo.acme/web.error"], "skipped: token verification failed");
  assert.equal(health.details["billing.actionsMinutes"], "skipped: token verification failed");
  assert.equal(ctx.calls.length, 1);
});

test("health with a forbidden or unreachable account stays unknown", async () => {
  const ctx = makeContext(() => githubFail(503, "down"));
  ctx.client.get = async () => {
    throw Object.assign(new Error("x"), { name: "GithubApiError", status: 503 });
  };
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.credential.state, "unknown");
  assert.equal(health.ok, false);
  assert.match(health.problems[0], /github error 503/);
});

test("health flags unreachable repositories and unavailable features with classes", async () => {
  const route = (call) => {
    if (call.path === "/repos/acme/api") return githubFail(404, "Not Found");
    if (call.path.endsWith("/dependabot/alerts")) return githubFail(403, "Dependabot alerts are disabled for this repository.");
    if (call.path.endsWith("/code-scanning/alerts")) return githubFail(404, "no analysis found");
    if (call.path.endsWith("/actions/runs")) return githubFail(403, "Resource not accessible by personal access token");
    return healthyRoute(call);
  };
  const health = await collectSourceHealth(makeContext(route), NOW);
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.ok(!health.problems.some((problem) => problem.includes("dependabot")));
  assert.equal(health.details["repo.acme/api.reachable"], false);
  assert.equal(health.details["repo.acme/api.error"], "not found");
  assert.equal(health.details["repo.acme/web.dependabot"], "unavailable: permission denied (dependabot alerts)");
  assert.equal(health.details["repo.acme/web.codeScanning"], "unavailable: not found");
  assert.equal(health.details["repo.acme/web.actions"], "unavailable: permission denied (actions)");
  assert.ok(health.problems.some((problem) => problem.includes("acme/api") && problem.includes("not reachable")));
  assert.ok(health.problems.some((problem) => problem.includes("workflow runs unavailable")));
  assert.ok(!JSON.stringify(health).includes("Dependabot alerts are disabled"));
});

test("health probes billing when an owner is configured and treats failure as optional", async () => {
  const ok = await collectSourceHealth(makeContext(healthyRoute, { repos: [REPOS[0]], owner: "acme" }), NOW);
  assert.equal(ok.details["billing.actionsMinutes"], "available");
  assert.equal(ok.ok, true);
  const route = (call) => (call.path.includes("/settings/billing/") ? githubFail(404, "Not Found") : healthyRoute(call));
  const missing = await collectSourceHealth(makeContext(route, { repos: [REPOS[0]], owner: "acme" }), NOW);
  assert.equal(missing.details["billing.actionsMinutes"], "unavailable: not found");
  assert.equal(missing.ok, true);
});

test("snapshot builds monthly series per repository with the contract shape", async () => {
  const ctx = makeContext(dataRoute(), { repos: [REPOS[0]] });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  assertNoPii(snapshot);
  assert.equal(snapshot.period.from, "2026-10-01T00:00:00.000Z");
  assert.equal(snapshot.period.to, "2026-11-18T23:59:59.000Z");
  const dims = { project: "alpha", repo: "acme/web" };
  const runs = seriesOf(snapshot, "workflow_runs");
  assert.deepEqual(runs.dimensions, dims);
  assert.deepEqual(runs.points, [
    { from: "2026-10-01", to: "2026-10-31", value: 4, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 2, completeness: "partial" },
  ]);
  assert.deepEqual(seriesOf(snapshot, "workflow_failures").points.map((point) => point.value), [1, 0]);
  assert.deepEqual(seriesOf(snapshot, "workflow_success_rate").points.map((point) => point.value), [2 / 3, 1]);
  assert.deepEqual(seriesOf(snapshot, "workflow_duration_median_s").points.map((point) => point.value), [60, 90]);
  assert.deepEqual(seriesOf(snapshot, "commits_default_branch").points.map((point) => point.value), [2, 1]);
  assert.deepEqual(seriesOf(snapshot, "prs_merged").points.map((point) => point.value), [1, 1]);
  assert.deepEqual(seriesOf(snapshot, "issues_opened").points.map((point) => point.value), [1, 1]);
  assert.deepEqual(seriesOf(snapshot, "issues_closed").points.map((point) => point.value), [0, 1]);
  assert.equal(seriesOf(snapshot, "issues_closed").points[0].completeness, "complete");
  assert.equal(seriesOf(snapshot, "issues_closed").points[1].completeness, "partial");
  const high = seriesOf(snapshot, "dependabot_open", "acme/web", "high");
  assert.deepEqual(high.points, [{ from: "2026-11-18", to: "2026-11-18", value: 2, completeness: "partial" }]);
  assert.equal(seriesOf(snapshot, "dependabot_open", "acme/web", "critical").points[0].value, 1);
  assert.equal(seriesOf(snapshot, "dependabot_open", "acme/web", "low").points[0].value, 0);
  assert.equal(seriesOf(snapshot, "dependabot_open", "acme/web", "unknown"), undefined);
  assert.equal(seriesOf(snapshot, "code_scanning_open", "acme/web", "low").points[0].value, 1);
  assert.equal(seriesOf(snapshot, "actions_minutes"), undefined);
  assert.equal(ctx.calls.every((call) => call.method === "GET"), true);
});

test("snapshot revision is stable and independent of the generation time", async () => {
  const first = await collectSourceSnapshot(makeContext(dataRoute(), { repos: [REPOS[0]] }), RANGE, NOW);
  const second = await collectSourceSnapshot(makeContext(dataRoute(), { repos: [REPOS[0]] }), RANGE, new Date(NOW.getTime() + 60000));
  assert.equal(first.revision, second.revision);
  assert.notEqual(first.generatedAt, second.generatedAt);
});

test("months are bucketed by the configured time zone", async () => {
  const route = dataRoute({
    commits: () => json([commit("2026-11-01T02:00:00Z"), commit("2026-11-01T04:00:00Z")]),
  });
  const ctx = makeContext(route, { repos: [REPOS[0]], timeZone: "America/Sao_Paulo" });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(snapshot.period.from, "2026-10-01T03:00:00.000Z");
  assert.equal(snapshot.period.to, "2026-11-19T02:59:59.000Z");
  assert.deepEqual(seriesOf(snapshot, "commits_default_branch").points.map((point) => point.value), [1, 1]);
  const commitsCall = ctx.calls.find((call) => call.path.endsWith("/commits"));
  assert.equal(commitsCall.query.since, "2026-10-01T03:00:00Z");
  const runsCall = ctx.calls.find((call) => call.path.endsWith("/actions/runs"));
  assert.equal(runsCall.query.created, "2026-10-01T03:00:00Z..2026-11-01T02:59:59Z");
});

test("failed fetches become unknown with a class note, never zero", async () => {
  const route = dataRoute({
    "actions/runs": () => githubFail(403, "nope"),
    commits: () => githubFail(404, "nope"),
    pulls: () => githubFail(500, "boom"),
    "dependabot/alerts": () => githubFail(403, "disabled"),
    "code-scanning/alerts": () => githubFail(404, "none"),
  });
  const snapshot = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]] }), RANGE, NOW);
  assertSnapshotShape(snapshot);
  for (const metric of ["workflow_runs", "workflow_failures", "workflow_success_rate", "workflow_duration_median_s", "commits_default_branch", "prs_merged"]) {
    for (const point of seriesOf(snapshot, metric).points) {
      assert.equal(point.value, null);
      assert.equal(point.completeness, "unknown");
    }
  }
  assert.equal(seriesOf(snapshot, "issues_opened").points[0].value, 1);
  assert.deepEqual(seriesOf(snapshot, "dependabot_open", "acme/web", "high").points.map((point) => point.value), [null, null]);
  assert.equal(seriesOf(snapshot, "code_scanning_open"), undefined);
  assert.ok(snapshot.notes.includes("acme/web: workflow runs 2026-10 unavailable: permission denied (actions)"));
  assert.ok(snapshot.notes.includes("acme/web: commits unavailable: not found"));
  assert.ok(snapshot.notes.includes("acme/web: pulls unavailable: github error 500"));
  assert.ok(snapshot.notes.includes("acme/web: dependabot alerts unavailable: permission denied (dependabot alerts)"));
  assert.ok(snapshot.notes.includes("acme/web: code scanning unavailable: not found"));
});

test("a transient code scanning error keeps unknown series instead of dropping them", async () => {
  const route = dataRoute({ "code-scanning/alerts": () => githubFail(502, "bad") });
  const snapshot = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]] }), RANGE, NOW);
  assert.equal(seriesOf(snapshot, "code_scanning_open", "acme/web", "other").points[0].value, null);
});

test("an empty repository counts zero events as complete", async () => {
  const route = dataRoute({
    commits: () => githubFail(409, "Git Repository is empty."),
    "actions/runs": () => json({ total_count: 0, workflow_runs: [] }),
    pulls: () => json([]),
    issues: () => json([]),
  });
  const snapshot = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]] }), { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.deepEqual(seriesOf(snapshot, "commits_default_branch").points, [{ from: "2026-10-01", to: "2026-10-31", value: 0, completeness: "complete" }]);
  assert.deepEqual(seriesOf(snapshot, "workflow_runs").points[0], { from: "2026-10-01", to: "2026-10-31", value: 0, completeness: "complete" });
  assert.deepEqual(seriesOf(snapshot, "workflow_success_rate").points[0], { from: "2026-10-01", to: "2026-10-31", value: null, completeness: "unknown" });
  assert.equal(seriesOf(snapshot, "dependabot_open", "acme/web", "high").points[0].value, null);
});

test("future periods are unknown and trigger no data requests", async () => {
  const ctx = makeContext(dataRoute(), { repos: [REPOS[0]] });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-12-01", to: "2026-12-31" }, NOW);
  assertSnapshotShape(snapshot);
  for (const series of snapshot.series) {
    for (const point of series.points) {
      assert.equal(point.value, null);
      assert.equal(point.completeness, "unknown");
    }
  }
  assert.ok(!ctx.calls.some((call) => call.path.endsWith("/actions/runs") || call.path.endsWith("/commits")));
});

test("a range ending before today leaves point in time series unknown", async () => {
  const snapshot = await collectSourceSnapshot(makeContext(dataRoute(), { repos: [REPOS[0]] }), { from: "2026-09-01", to: "2026-09-30" }, NOW);
  assert.deepEqual(seriesOf(snapshot, "dependabot_open", "acme/web", "high").points, [{ from: "2026-09-01", to: "2026-09-30", value: null, completeness: "unknown" }]);
  assert.equal(seriesOf(snapshot, "workflow_runs").points[0].completeness, "complete");
});

test("runs over the API result ceiling use the API total and sample the rest as partial", async () => {
  const route = dataRoute({
    "actions/runs": (call) =>
      call.query.created?.startsWith("2026-10-01")
        ? json({ total_count: 1500, workflow_runs: [run("2026-10-02T10:00:00Z", "failure", { seconds: 50 }), run("2026-10-03T10:00:00Z", "success", { seconds: 70 })] })
        : undefined,
  });
  const snapshot = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]] }), RANGE, NOW);
  assert.deepEqual(seriesOf(snapshot, "workflow_runs").points[0], { from: "2026-10-01", to: "2026-10-31", value: 1500, completeness: "complete" });
  assert.deepEqual(seriesOf(snapshot, "workflow_failures").points[0], { from: "2026-10-01", to: "2026-10-31", value: 1, completeness: "partial" });
  assert.equal(seriesOf(snapshot, "workflow_success_rate").points[0].completeness, "partial");
  assert.equal(seriesOf(snapshot, "workflow_duration_median_s").points[0].completeness, "partial");
  assert.equal(seriesOf(snapshot, "workflow_runs").points[1].completeness, "partial");
  assert.ok(snapshot.notes.some((note) => note.includes("2026-10 exceed the API result limit")));
});

test("a truncated open month keeps the API total partial", async () => {
  const route = dataRoute({
    "actions/runs": () => json({ total_count: 1200, workflow_runs: [run("2026-11-02T10:00:00Z")] }),
  });
  const snapshot = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]] }), { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.deepEqual(seriesOf(snapshot, "workflow_runs").points[0], { from: "2026-11-01", to: "2026-11-18", value: 1200, completeness: "partial" });
});

test("a page cap without a total keeps the sampled count partial", async () => {
  const endless = (call) => {
    const page = Number(call.query.page ?? 1);
    return json({ workflow_runs: [run("2026-10-02T10:00:00Z")] }, { headers: linkHeader(`https://api.github.com/repos/acme/web/actions/runs?page=${page + 1}`) });
  };
  const route = dataRoute({ "actions/runs": endless });
  const snapshot = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]] }), { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.deepEqual(seriesOf(snapshot, "workflow_runs").points[0], { from: "2026-10-01", to: "2026-10-31", value: 10, completeness: "partial" });
});

test("a secondary limit on a 13 month two repository snapshot stops the whole run", async () => {
  const ctx = makeContext(() => githubFail(403, "You have exceeded a secondary rate limit."));
  const snapshot = await collectSourceSnapshot(ctx, { from: "2025-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  parseSourceSnapshot(snapshot);
  assert.ok(ctx.calls.length <= 3 * MAX_CONCURRENCY, `calls ${ctx.calls.length}`);
  assert.ok(ctx.delays.reduce((total, ms) => total + ms, 0) <= 60000);
  for (const series of snapshot.series) {
    for (const point of series.points) {
      assert.equal(point.value, null);
      assert.equal(point.completeness, "unknown");
    }
  }
  assert.ok(snapshot.notes.some((note) => note.startsWith("rate limit reached")));
  assert.ok(snapshot.notes.some((note) => note.includes("rate limited")));
});

test("a secondary limit during health ends the run with a problem and no more calls", async () => {
  const ctx = makeContext(() => githubFail(429, "slow"));
  const health = await collectSourceHealth(ctx, NOW);
  parseSourceHealth(health);
  assert.equal(health.ok, false);
  assert.ok(ctx.calls.length <= 2);
  assert.ok(health.problems.includes("rate limit reached: some checks were skipped"));
});

test("health and snapshot outputs pass the Hub parser rules", async () => {
  const route = dataRoute({ "settings/billing/usage": () => json({ usageItems: [{ product: "Actions", unitType: "Minutes", quantity: 12 }] }) });
  const options = { owner: "acme", accountProject: "vbss", timeZone: "America/Sao_Paulo" };
  const health = parseSourceHealth(await collectSourceHealth(makeContext(route, options), NOW));
  assert.equal(health.credential.state, "valid");
  const ranges = [RANGE, { from: "2026-12-01", to: "2026-12-31" }, { from: "2026-09-01", to: "2026-09-30" }];
  for (const range of ranges) {
    const snapshot = parseSourceSnapshot(await collectSourceSnapshot(makeContext(route, options), range, NOW));
    assert.ok(snapshot.series.length > 0);
    for (const item of snapshot.series) assert.match(item.dimensions.project, /^[A-Za-z0-9_.-]+$/);
  }
  parseSourceHealth(await collectSourceHealth(makeContext(() => githubFail(500, "x"), options), NOW));
});

test("truncated activity lists make older months partial or unknown", async () => {
  const endless = (call) => {
    const page = Number(call.query.page ?? 1);
    return json([commit(`2026-11-${String(20 - page).padStart(2, "0")}T10:00:00Z`)], { headers: linkHeader(`https://api.github.com/repos/acme/web/commits?page=${page + 1}`) });
  };
  const route = dataRoute({ commits: endless });
  const snapshot = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]] }), { from: "2026-09-01", to: "2026-11-18" }, NOW);
  const points = seriesOf(snapshot, "commits_default_branch").points;
  assert.equal(points[0].completeness, "unknown");
  assert.equal(points[0].value, null);
  assert.equal(points[1].completeness, "unknown");
  assert.equal(points[2].completeness, "partial");
  assert.ok(snapshot.notes.some((note) => note.includes("commits list truncated")));
});

test("truncation keeps newer complete months complete", async () => {
  const endless = (call) => {
    const page = Number(call.query.page ?? 1);
    return json([commit(`2026-10-${String(30 - page).padStart(2, "0")}T10:00:00Z`)], { headers: linkHeader(`https://api.github.com/repos/acme/web/commits?page=${page + 1}`) });
  };
  const route = dataRoute({ commits: endless });
  const snapshot = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]] }), { from: "2026-10-01", to: "2026-11-30" }, new Date("2026-12-05T00:00:00Z"));
  const points = seriesOf(snapshot, "commits_default_branch").points;
  assert.equal(points[0].completeness, "partial");
  assert.equal(points[1].completeness, "complete");
  assert.equal(points[1].value, 0);
});

test("skipped events and truncated alert lists are noted", async () => {
  const endlessAlerts = (call) => {
    const page = Number(call.query.after ?? 1);
    return json([dependabotAlert("low"), { number: 7 }], { headers: linkHeader(`https://api.github.com/repos/acme/web/dependabot/alerts?after=${page + 1}`) });
  };
  const route = dataRoute({
    commits: () => json([commit("2026-10-02T10:00:00Z"), { commit: {} }]),
    "dependabot/alerts": endlessAlerts,
    "code-scanning/alerts": (call) => json([scanningAlert("low")], { headers: linkHeader(`https://api.github.com/repos/acme/web/code-scanning/alerts?page=${Number(call.query.page ?? 1) + 1}`) }),
  });
  const snapshot = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]] }), RANGE, NOW);
  assert.ok(snapshot.notes.includes("acme/web: 1 commits without a timestamp were ignored"));
  assert.ok(snapshot.notes.includes("acme/web: dependabot alert list truncated, counts are partial"));
  assert.ok(snapshot.notes.includes("acme/web: code scanning alert list truncated, counts are partial"));
  assert.ok(seriesOf(snapshot, "dependabot_open", "acme/web", "unknown"));
});

test("account actions minutes are monthly, partial for the open month and feature detected", async () => {
  const usage = (call) =>
    json({ usageItems: [{ product: "Actions", unitType: "Minutes", quantity: call.query.month === "10" ? 250 : 40 }] });
  const route = dataRoute({ "settings/billing/usage": usage });
  const ctx = makeContext(route, { repos: [REPOS[0]], owner: "acme", accountProject: "vbss" });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  const minutes = seriesOf(snapshot, "actions_minutes");
  assert.deepEqual(minutes.dimensions, { project: "vbss", owner: "acme" });
  assert.deepEqual(minutes.points, [
    { from: "2026-10-01", to: "2026-10-31", value: 250, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 40, completeness: "partial" },
  ]);
  assert.equal(minutes.unit, "minutes");
});

test("actions minutes drop out when billing is unavailable and are unknown on transient errors", async () => {
  const denied = dataRoute({ "settings/billing/usage": () => githubFail(403, "Resource not accessible") });
  const snapshot = await collectSourceSnapshot(makeContext(denied, { repos: [REPOS[0]], owner: "acme", accountProject: "vbss" }), RANGE, NOW);
  assert.equal(seriesOf(snapshot, "actions_minutes"), undefined);
  assert.ok(snapshot.notes.includes("actions_minutes unavailable: permission denied (plan)"));
  const flaky = dataRoute({ "settings/billing/usage": (call) => (call.query.month === "10" ? githubFail(500, "x") : undefined) });
  const partial = await collectSourceSnapshot(makeContext(flaky, { repos: [REPOS[0]], owner: "acme", accountProject: "vbss" }), RANGE, NOW);
  assert.deepEqual(seriesOf(partial, "actions_minutes").points.map((point) => point.value), [null, 100]);
  assert.ok(partial.notes.includes("actions_minutes 2026-10 unavailable: github error 500"));
});

test("actions minutes need the account project and ignore months cut by the range", async () => {
  const route = dataRoute();
  const noProject = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]], owner: "acme" }), RANGE, NOW);
  assert.equal(seriesOf(noProject, "actions_minutes"), undefined);
  assert.ok(noProject.notes.includes("actions_minutes disabled: GITHUB_ACCOUNT_PROJECT is not set"));
  const cut = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]], owner: "acme", accountProject: "vbss" }), { from: "2026-10-10", to: "2026-12-05" }, NOW);
  assert.deepEqual(seriesOf(cut, "actions_minutes").points.map((point) => point.value), [null, 100, null]);
  assert.ok(cut.notes.some((note) => note.includes("months cut by from/to are unknown")));
  const past = await collectSourceSnapshot(makeContext(route, { repos: [REPOS[0]], owner: "acme", accountProject: "vbss" }), { from: "2026-09-01", to: "2026-09-20" }, NOW);
  assert.equal(seriesOf(past, "actions_minutes").points[0].value, null);
});

test("unexpected non API failures are noted as internal errors without their text", async () => {
  const ctx = makeContext(dataRoute(), { repos: [REPOS[0]] });
  ctx.client.get = async () => {
    throw new TypeError("secret detail");
  };
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(snapshot.notes.length, 7);
  assert.ok(snapshot.notes.every((note) => note.endsWith("unavailable: internal error")));
  assert.ok(!JSON.stringify(snapshot).includes("secret detail"));
});

test("series are sorted deterministically across repositories and projects stay separate", async () => {
  const snapshot = await collectSourceSnapshot(makeContext(dataRoute()), RANGE, NOW);
  const keys = snapshot.series.map((series) => `${series.dimensions.project}|${series.dimensions.repo}|${series.metric}`);
  assert.deepEqual(keys, [...keys].sort());
  assert.deepEqual([...new Set(snapshot.series.map((series) => series.dimensions.project))], ["alpha", "beta"]);
});

test("invalid ranges are rejected", async () => {
  const ctx = makeContext(dataRoute());
  await assert.rejects(collectSourceSnapshot(ctx, { from: "2026-11-18", to: "2026-10-01" }, NOW), /before from/);
});
