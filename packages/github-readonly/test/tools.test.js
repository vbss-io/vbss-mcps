import assert from "node:assert/strict";
import { test } from "node:test";
import { registerTools } from "../src/tools.js";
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
  makeContext,
  makeFakeServer,
  parseText,
  pull,
  run,
  scanningAlert,
} from "./helpers.js";

function route(call) {
  const { path } = call;
  if (path.endsWith("/actions/runs")) {
    const runs = [run("2026-11-02T10:00:00Z", "success", { seconds: 100 }), run("2026-11-03T10:00:00Z", "failure", { name: "Deploy", seconds: 20 }), run("2026-11-04T10:00:00Z", "success", { seconds: 300 })];
    return json({ total_count: runs.length, workflow_runs: runs });
  }
  if (path.endsWith("/commits")) return json([commit("2026-11-05T10:00:00Z")]);
  if (path.endsWith("/pulls")) return json([pull("2026-11-04T10:00:00Z", "2026-11-06T10:00:00Z")]);
  if (path.endsWith("/issues")) return json([issue("2026-11-02T10:00:00Z", "2026-11-03T10:00:00Z")]);
  if (path.endsWith("/dependabot/alerts")) return json([dependabotAlert("high"), dependabotAlert("low")]);
  if (path.endsWith("/code-scanning/alerts")) return json([scanningAlert("critical")]);
  return healthyRoute(call);
}

function setup(overrides = {}, options = {}) {
  const ctx = makeContext(overrides.route ?? route, options);
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
  return { ...ctx, server };
}

test("registers the documented tool set", () => {
  const { server } = setup();
  assert.deepEqual([...server.tools.keys()].sort(), [
    "activity_summary",
    "actions_usage",
    "list_repos",
    "security_alerts_summary",
    "source_health",
    "source_snapshot",
    "workflow_runs_summary",
  ].sort());
});

test("list_repos returns configured repositories only and reports failures as classes", async () => {
  const { server, calls } = setup({
    route: (call) => (call.path === "/repos/acme/api" ? githubFail(404, "Not Found") : route(call)),
  });
  const result = parseText(await server.call("list_repos"));
  assert.deepEqual(result.repos[0], {
    repo: "acme/web",
    project: "alpha",
    fullName: "acme/web",
    defaultBranch: "main",
    visibility: "private",
    archived: false,
    pushedAt: "2026-11-17T10:00:00Z",
  });
  assert.deepEqual(result.repos[1], { repo: "acme/api", project: "beta", error: "not found" });
  assert.equal(calls.length, 2);
  assertNoPii(result);
});

test("workflow_runs_summary aggregates by conclusion, workflow and month", async () => {
  const { server } = setup();
  const result = parseText(await server.call("workflow_runs_summary", { repo: "acme/web", from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(result.repo, "acme/web");
  assert.equal(result.overall.runs, 3);
  assert.deepEqual(result.overall.byConclusion, { failure: 1, success: 2 });
  assert.equal(result.overall.medianDurationSeconds, 100);
  assert.equal(result.overall.successRate, 2 / 3);
  assert.deepEqual(result.overall.byWorkflow.map((item) => item.name), ["CI", "Deploy"]);
  assert.equal(result.months[0].completeness, "partial");
  assert.equal(result.months[0].summary.runs, 3);
  assertNoPii(result);
});

test("workflow_runs_summary resolves short names, rejects unknown repositories and bad ranges", async () => {
  const { server } = setup();
  const byName = parseText(await server.call("workflow_runs_summary", { repo: "API", from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(byName.repo, "acme/api");
  const unknown = await server.call("workflow_runs_summary", { repo: "other/thing", from: "2026-11-01", to: "2026-11-18" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /not configured/);
  const badRange = await server.call("workflow_runs_summary", { repo: "acme/web", from: "2026-11-18", to: "2026-11-01" });
  assert.match(badRange.content[0].text, /before from/);
  const dup = setup({}, { repos: [REPOS[0], { key: "beta/web", owner: "beta", name: "web", project: "gamma" }] });
  const ambiguous = await dup.server.call("workflow_runs_summary", { repo: "web", from: "2026-11-01", to: "2026-11-18" });
  assert.match(ambiguous.content[0].text, /matches several repositories/);
});

test("workflow_runs_summary shows an error class per month on failure", async () => {
  const { server } = setup({ route: (call) => (call.path.endsWith("/actions/runs") ? githubFail(403, "x") : route(call)) });
  const result = parseText(await server.call("workflow_runs_summary", { repo: "acme/web", from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(result.months[0].error, "permission denied (actions)");
  assert.equal(result.months[0].completeness, "unknown");
  assert.equal(result.overall.runs, 0);
});

test("security_alerts_summary returns counts for all or one repository", async () => {
  const { server } = setup({
    route: (call) => (call.path === "/repos/acme/api/code-scanning/alerts" ? githubFail(404, "none") : route(call)),
  });
  const all = parseText(await server.call("security_alerts_summary", {}));
  assert.equal(all.repos.length, 2);
  assert.equal(all.repos[0].dependabot.open, 2);
  assert.equal(all.repos[0].dependabot.bySeverity.high, 1);
  assert.equal(all.repos[0].codeScanning.bySeverity.critical, 1);
  assert.deepEqual(all.repos[1].codeScanning, { available: false, error: "not found" });
  assertNoPii(all);
  const one = parseText(await server.call("security_alerts_summary", { repo: "acme/web" }));
  assert.equal(one.repos.length, 1);
  const bad = await server.call("security_alerts_summary", { repo: "nope/nope" });
  assert.equal(bad.isError, true);
});

test("activity_summary reports monthly counts without identities", async () => {
  const { server } = setup();
  const result = parseText(await server.call("activity_summary", { repo: "acme/web", from: "2026-11-01", to: "2026-11-18" }));
  const month = result.months[0];
  assert.equal(month.month, "2026-11");
  assert.deepEqual(month.commits, { value: 1, completeness: "partial" });
  assert.equal(month.prsMerged.value, 1);
  assert.equal(month.prsOpened.value, 1);
  assert.equal(month.issuesOpened.value, 1);
  assert.equal(month.issuesClosed.value, 1);
  assert.deepEqual(result.errors, {});
  assertNoPii(result);
});

test("activity_summary lists per kind errors and fails on unknown repositories", async () => {
  const { server } = setup({ route: (call) => (call.path.endsWith("/pulls") ? githubFail(403, "x") : route(call)) });
  const result = parseText(await server.call("activity_summary", { repo: "acme/web", from: "2026-11-01", to: "2026-11-18" }));
  assert.deepEqual(result.errors, { pulls: "permission denied (pull requests)" });
  assert.equal(result.months[0].prsMerged.value, null);
  const bad = await server.call("activity_summary", { repo: "nope", from: "2026-11-01", to: "2026-11-18" });
  assert.equal(bad.isError, true);
});

test("actions_usage needs an owner and reports minutes or the failure class", async () => {
  const disabled = setup();
  const off = await disabled.server.call("actions_usage", {});
  assert.equal(off.isError, true);
  assert.match(off.content[0].text, /GITHUB_OWNER is not set/);
  const enabled = setup({}, { owner: "acme" });
  const current = parseText(await enabled.server.call("actions_usage", {}));
  assert.deepEqual(current, { owner: "acme", year: 2026, month: 11, minutes: 100, usageLines: 1 });
  const chosen = parseText(await enabled.server.call("actions_usage", { year: 2026, month: 9 }));
  assert.equal(chosen.month, 9);
  assert.equal(enabled.calls.at(-1).query.month, "9");
  const denied = setup({ route: (call) => (call.path.includes("/billing/") ? githubFail(403, "x") : route(call)) }, { owner: "acme" });
  const result = await denied.server.call("actions_usage", {});
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "Error: permission denied (plan)");
});

test("source_health and source_snapshot expose the contract documents", async () => {
  const { server } = setup({}, { repos: [REPOS[0]] });
  const health = parseText(await server.call("source_health"));
  assertHealthShape(health);
  assert.equal(health.ok, true);
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assertSnapshotShape(snapshot);
  assert.ok(snapshot.series.some((series) => series.metric === "workflow_runs"));
  assertNoPii(snapshot);
  const invalid = await server.call("source_snapshot", { from: "bad", to: "2026-11-18" });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /Invalid from/);
});

test("source tools turn unexpected API failures into class errors", async () => {
  const { server, client } = setup({}, { repos: [REPOS[0]] });
  client.get = async () => {
    throw Object.assign(new Error("secret remote text"), { name: "GithubApiError", status: 500 });
  };
  const health = parseText(await server.call("source_health"));
  assert.equal(health.credential.state, "unknown");
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assert.ok(!JSON.stringify(snapshot).includes("secret remote text"));
});
