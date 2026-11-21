import assert from "node:assert/strict";
import { test } from "node:test";
import {
  codeScanningSeverity,
  dependabotSeverity,
  fetchActionsUsage,
  fetchCodeScanningOpen,
  fetchCommits,
  fetchDependabotOpen,
  fetchIssues,
  fetchPages,
  fetchPulls,
  fetchRepo,
  fetchWorkflowRuns,
  isActionsUsage,
  probeAlerts,
  probeWorkflowRuns,
  publicRun,
} from "../src/github.js";
import { REPOS, commit, dependabotAlert, githubFail, issue, json, linkHeader, makeContext, pull, repoBody, run, scanningAlert } from "./helpers.js";

const WEB = REPOS[0];

test("fetchPages follows Link next until the end", async () => {
  const ctx = makeContext((call) => {
    if (call.query.page === "3") return json([5]);
    if (call.query.page === "2") return json([3, 4], { headers: linkHeader("https://api.github.com/repos/acme/web/commits?per_page=100&page=3") });
    return json([1, 2], { headers: linkHeader("https://api.github.com/repos/acme/web/commits?per_page=100&page=2") });
  });
  const result = await fetchPages(ctx.client, "/repos/acme/web/commits", { since: "x" });
  assert.deepEqual(result.items, [1, 2, 3, 4, 5]);
  assert.equal(result.truncated, false);
  assert.equal(result.pages, 3);
  assert.equal(ctx.calls[0].query.per_page, "100");
  assert.equal(ctx.calls[0].query.since, "x");
});

test("fetchPages truncates at the page cap and on a repeated cursor", async () => {
  const endless = makeContext((call) => {
    const page = Number(call.query.page ?? 1);
    return json([page], { headers: linkHeader(`https://api.github.com/repos/acme/web/commits?page=${page + 1}`) });
  });
  const capped = await fetchPages(endless.client, "/repos/acme/web/commits", {}, { maxPages: 3 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.pages, 3);
  const loop = makeContext(() => json([1], { headers: linkHeader("https://api.github.com/repos/acme/web/commits?page=2") }));
  const looped = await fetchPages(loop.client, "/repos/acme/web/commits", {}, { maxPages: 10 });
  assert.equal(looped.truncated, true);
  assert.equal(looped.pages, 2);
});

test("fetchPages stops early when the stop predicate matches and rejects bad shapes", async () => {
  const ctx = makeContext(() => json([1, 2], { headers: linkHeader("https://api.github.com/x?page=2") }));
  const stopped = await fetchPages(ctx.client, "/x", {}, { stop: (batch) => batch.includes(2) });
  assert.equal(stopped.truncated, false);
  assert.equal(ctx.calls.length, 1);
  const shape = makeContext(() => json({ nope: true }));
  await assert.rejects(fetchPages(shape.client, "/x", {}), (error) => error.kind === "shape");
});

test("fetchRepo reads public fields and tolerates missing ones", async () => {
  const ctx = makeContext((call) => json(repoBody(call.path)));
  assert.deepEqual(await fetchRepo(ctx.client, WEB), {
    fullName: "acme/web",
    defaultBranch: "main",
    visibility: "private",
    archived: false,
    pushedAt: "2026-11-17T10:00:00Z",
  });
  const sparse = makeContext(() => json({ private: false }));
  assert.deepEqual(await fetchRepo(sparse.client, WEB), { fullName: "acme/web", defaultBranch: null, visibility: "public", archived: null, pushedAt: null });
  const bare = makeContext(() => json({ private: true }));
  assert.equal((await fetchRepo(bare.client, WEB)).visibility, "private");
  const none = makeContext(() => json({}));
  assert.equal((await fetchRepo(none.client, WEB)).visibility, null);
  const list = makeContext(() => json([1]));
  await assert.rejects(fetchRepo(list.client, WEB), (error) => error.kind === "shape");
});

test("publicRun keeps only name, outcome and duration", () => {
  assert.deepEqual(publicRun(run("2026-11-17T10:00:00Z", "failure", { name: "Deploy", seconds: 90 })), { name: "Deploy", outcome: "failure", durationMs: 90000 });
  assert.deepEqual(publicRun(run("2026-11-17T10:00:00Z", null, { status: "in_progress" })), { name: "CI", outcome: "in_progress", durationMs: null });
  assert.deepEqual(publicRun({ name: "", conclusion: "success", status: "completed", run_started_at: "bad", updated_at: "bad" }), { name: "(unnamed)", outcome: "success", durationMs: null });
  assert.deepEqual(publicRun({ status: "completed", run_started_at: "2026-11-17T10:00:10Z", updated_at: "2026-11-17T10:00:00Z" }).durationMs, null);
  assert.deepEqual(publicRun(null), { name: "(unnamed)", outcome: "unknown", durationMs: null });
});

test("fetchWorkflowRuns uses the created range and flags the 1000 result ceiling", async () => {
  const ctx = makeContext(() => json({ total_count: 2, workflow_runs: [run("2026-11-02T10:00:00Z"), run("2026-11-03T10:00:00Z", "failure")] }));
  const result = await fetchWorkflowRuns(ctx.client, WEB, { createdFrom: "2026-11-01T00:00:00Z", createdTo: "2026-11-30T23:59:59Z" });
  assert.equal(ctx.calls[0].query.created, "2026-11-01T00:00:00Z..2026-11-30T23:59:59Z");
  assert.equal(result.runs.length, 2);
  assert.equal(result.truncated, false);
  const big = makeContext(() => json({ total_count: 1500, workflow_runs: [run("2026-11-02T10:00:00Z")] }));
  assert.equal((await fetchWorkflowRuns(big.client, WEB, { createdFrom: "a", createdTo: "b" })).truncated, true);
  const broken = makeContext(() => json({ total_count: 0 }));
  await assert.rejects(fetchWorkflowRuns(broken.client, WEB, { createdFrom: "a", createdTo: "b" }), (error) => error.kind === "shape");
});

test("probes read one item", async () => {
  const ctx = makeContext((call) => (call.path.endsWith("/actions/runs") ? json({ workflow_runs: [] }) : json([])));
  assert.equal(await probeWorkflowRuns(ctx.client, WEB), null);
  assert.equal(await probeAlerts(ctx.client, WEB, "dependabot"), true);
  assert.equal(ctx.calls[0].query.per_page, "1");
  const bad = makeContext(() => json({}));
  await assert.rejects(probeWorkflowRuns(bad.client, WEB), (error) => error.kind === "shape");
  await assert.rejects(probeAlerts(bad.client, WEB, "code-scanning"), (error) => error.kind === "shape");
});

test("severity classifiers prefer advisory then vulnerability", () => {
  assert.equal(dependabotSeverity(dependabotAlert("HIGH")), "high");
  assert.equal(dependabotSeverity({ security_vulnerability: { severity: "low" } }), "low");
  assert.equal(dependabotSeverity({ security_advisory: { severity: "weird" } }), "unknown");
  assert.equal(dependabotSeverity(null), "unknown");
  assert.equal(codeScanningSeverity(scanningAlert("critical")), "critical");
  assert.equal(codeScanningSeverity(scanningAlert(null, "note")), "other");
});

test("alert counts group by severity", async () => {
  const ctx = makeContext((call) => {
    if (call.path.endsWith("/dependabot/alerts")) return json([dependabotAlert("high"), dependabotAlert("high"), dependabotAlert("low"), { number: 9 }]);
    return json([scanningAlert("medium"), scanningAlert(null)]);
  });
  const dependabot = await fetchDependabotOpen(ctx.client, WEB);
  assert.deepEqual(dependabot.counts, { critical: 0, high: 2, medium: 0, low: 1, unknown: 1 });
  assert.equal(dependabot.total, 4);
  assert.equal(ctx.calls[0].query.state, "open");
  const scanning = await fetchCodeScanningOpen(ctx.client, WEB);
  assert.deepEqual(scanning.counts, { critical: 0, high: 0, medium: 1, low: 0, other: 1 });
});

test("fetchCommits reads author or committer dates and treats an empty repository as zero", async () => {
  const noCommitter = { commit: { author: { date: "2026-11-05T10:00:00Z" }, committer: null } };
  const nothing = { commit: {} };
  const ctx = makeContext(() => json([commit("2026-11-10T10:00:00Z"), noCommitter, nothing]));
  const result = await fetchCommits(ctx.client, WEB, { sinceIso: "2026-11-01T00:00:00Z", untilIso: "2026-11-30T23:59:59Z" });
  assert.equal(result.events.length, 2);
  assert.equal(result.skipped, 1);
  assert.equal(result.oldestMs, Date.parse("2026-11-05T10:00:00Z"));
  assert.equal(ctx.calls[0].query.since, "2026-11-01T00:00:00Z");
  assert.equal(ctx.calls[0].query.sha, undefined);
  const empty = makeContext(() => githubFail(409, "Git Repository is empty."));
  assert.deepEqual(await fetchCommits(empty.client, WEB, { sinceIso: "a", untilIso: "b" }), { events: [], skipped: 0, truncated: false, oldestMs: null });
  const failing = makeContext(() => githubFail(404));
  await assert.rejects(fetchCommits(failing.client, WEB, { sinceIso: "a", untilIso: "b" }), { status: 404 });
  const none = makeContext(() => json([]));
  assert.equal((await fetchCommits(none.client, WEB, { sinceIso: "a", untilIso: "b" })).oldestMs, null);
});

test("fetchPulls pages by update time and stops once older than the window", async () => {
  const ctx = makeContext(() =>
    json(
      [pull("2026-11-10T10:00:00Z", "2026-11-12T10:00:00Z"), pull("2026-09-01T10:00:00Z", null, "2026-09-02T00:00:00Z"), { title: "secret-title" }],
      { headers: linkHeader("https://api.github.com/repos/acme/web/pulls?page=2") }
    )
  );
  const result = await fetchPulls(ctx.client, WEB, { sinceMs: Date.parse("2026-10-01T00:00:00Z") });
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.calls[0].query.sort, "updated");
  assert.equal(result.truncated, false);
  assert.equal(result.events.length, 2);
  assert.equal(result.skipped, 1);
  assert.equal(result.events[0].mergedMs, Date.parse("2026-11-12T10:00:00Z"));
  assert.equal(result.oldestMs, Date.parse("2026-09-02T00:00:00Z"));
});

test("fetchIssues drops pull requests and counts open and closed", async () => {
  const ctx = makeContext(() => json([issue("2026-11-02T10:00:00Z", "2026-11-03T10:00:00Z"), issue("2026-11-04T10:00:00Z", null, { isPull: true }), { number: 1 }]));
  const result = await fetchIssues(ctx.client, WEB, { sinceIso: "2026-11-01T00:00:00Z" });
  assert.equal(result.events.length, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.events[0].closedMs, Date.parse("2026-11-03T10:00:00Z"));
  assert.equal(ctx.calls[0].query.since, "2026-11-01T00:00:00Z");
});

test("actions usage sums Actions minutes only", async () => {
  assert.equal(isActionsUsage({ product: "Actions", unitType: "Minutes" }), true);
  assert.equal(isActionsUsage({ product: "Copilot", unitType: "Minutes" }), false);
  assert.equal(isActionsUsage({ product: "Actions", unitType: "GigabyteHours" }), false);
  assert.equal(isActionsUsage(null), false);
  const ctx = makeContext(() =>
    json({
      usageItems: [
        { product: "Actions", unitType: "Minutes", quantity: 10.255 },
        { product: "actions", unitType: "minutes", quantity: "5" },
        { product: "Copilot", unitType: "Requests", quantity: 99 },
      ],
    })
  );
  const result = await fetchActionsUsage(ctx.client, "acme", { year: 2026, month: 11 });
  assert.deepEqual(result, { minutes: 15.26, items: 3 });
  assert.equal(ctx.calls[0].path, "/users/acme/settings/billing/usage");
  assert.deepEqual(ctx.calls[0].query, { year: "2026", month: "11" });
  const none = makeContext(() => json({ usageItems: [] }));
  assert.equal((await fetchActionsUsage(none.client, "acme", { year: 2026, month: 11 })).minutes, 0);
  const noList = makeContext(() => json({}));
  await assert.rejects(fetchActionsUsage(noList.client, "acme", { year: 2026, month: 11 }), (error) => error.kind === "shape");
  const badQuantity = makeContext(() => json({ usageItems: [{ product: "Actions", unitType: "Minutes", quantity: "many" }] }));
  await assert.rejects(fetchActionsUsage(badQuantity.client, "acme", { year: 2026, month: 11 }), (error) => error.kind === "shape");
});
