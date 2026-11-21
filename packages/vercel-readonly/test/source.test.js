import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import {
  assertHealthShape,
  assertSnapshotShape,
  deployment,
  deploymentsPage,
  healthyRoute,
  json,
  makeContext,
  NOW,
  TEAM,
  TOKEN,
  vercelFail,
} from "./helpers.js";

test("source_health in user mode reports a valid token, reachable projects and the latest deployment", async () => {
  const ctx = makeContext(healthyRoute);
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.equal(health.checkedAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual(health.credential, { state: "valid", expiresAt: null });
  assert.equal(health.latestDataAt, "2026-11-17T10:00:00.000Z");
  assert.equal(health.details["account.mode"], "user");
  assert.equal("account.name" in health.details, false);
  assert.equal(health.details.webAnalytics, "disabled");
  assert.equal(health.details["capability.billing"], "disabled");
  assert.equal(health.details.deploymentsApi, "v7");
  assert.equal(health.details["project.web-app.reachable"], true);
  assert.equal(health.details["project.web-app.framework"], "nextjs");
  assert.equal(health.details["project.web-app.latestDeploymentState"], "READY");
  assert.equal(health.details["project.prj_bbb222.deploymentsOk"], true);
  assert.equal(health.details.projectCount, 2);
  assert.deepEqual(health.problems, []);
  assert.ok(ctx.calls.every((call) => call.method === "GET"));
  assert.ok(!JSON.stringify(health).includes("demo@example.test"));
  assert.ok(!JSON.stringify(health).includes(TOKEN));
});

test("source_health in team mode checks the team and sends the team id", async () => {
  const ctx = makeContext(healthyRoute, { teamId: TEAM });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.ok, true);
  assert.equal(health.details["account.mode"], "team");
  assert.equal("account.name" in health.details, false);
  assert.equal(ctx.calls[0].path, `/v2/teams/${TEAM}`);
  const metadata = ctx.calls.filter((call) => call.path === "/v5/user/tokens/current");
  assert.equal(metadata.length, 1);
  assert.equal(metadata[0].query.teamId, undefined);
  assert.ok(ctx.calls.filter((call) => call !== metadata[0]).every((call) => call.query.teamId === TEAM));
});

test("source_health tolerates sparse account and project answers", async () => {
  const ctx = makeContext(
    (call) => {
      if (call.path.startsWith("/v2/teams/")) return json({ name: "Only Name" });
      if (call.path === "/v7/deployments") return deploymentsPage([]);
      return healthyRoute(call);
    },
    { teamId: TEAM }
  );
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal("account.name" in health.details, false);
  assert.equal(health.latestDataAt, null);
  assert.equal(health.details["project.web-app.latestDeploymentAt"], null);
  assert.equal(health.details["project.web-app.latestDeploymentState"], null);
  const noName = makeContext((call) => (call.path === "/v2/user" ? json({}) : healthyRoute(call)));
  assert.equal((await collectSourceHealth(noName, NOW)).ok, true);
  const bare = makeContext((call) => (call.path.startsWith("/v2/teams/") ? json({}) : healthyRoute(call)), { teamId: TEAM });
  assert.equal((await collectSourceHealth(bare, NOW)).ok, true);
});

test("source_health maps an invalid token to expired and skips the projects", async () => {
  const ctx = makeContext(() => vercelFail(403, `Not authorized: Invalid token ${TOKEN}`, { invalidToken: true }));
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "expired");
  assert.equal(ctx.calls.length, 1);
  assert.equal(health.details["project.web-app.reachable"], false);
  assert.match(health.details["project.web-app.error"], /skipped/);
  assert.match(health.problems[0], /token verification failed: HTTP 403/);
  assert.ok(!JSON.stringify(health).includes(TOKEN));
});

test("source_health maps other auth and server failures to unknown", async () => {
  const noAccess = makeContext(() => vercelFail(403, "You are not a member of this team"));
  assert.equal((await collectSourceHealth(noAccess, NOW)).credential.state, "unknown");
  const unauthorized = makeContext(() => vercelFail(401, "Unauthorized", { code: "unauthorized" }));
  const health = await collectSourceHealth(unauthorized, NOW);
  assert.equal(health.credential.state, "unknown");
  assert.equal(health.ok, false);
  const down = makeContext(() => vercelFail(500, "internal", { code: "internal_server_error" }));
  assert.equal((await collectSourceHealth(down, NOW)).credential.state, "unknown");
});

test("source_health marks an unreachable project and a failing deployments query as problems", async () => {
  const ctx = makeContext((call) => {
    if (call.path === "/v9/projects/prj_bbb222") return vercelFail(404, "Project not found", { code: "not_found" });
    if (call.path === "/v7/deployments") return vercelFail(500, `boom ${TOKEN}`, { code: "internal_server_error" });
    return healthyRoute(call);
  });
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "valid");
  assert.equal(health.details["project.prj_bbb222.reachable"], false);
  assert.equal(health.details["project.web-app.deploymentsOk"], false);
  assert.equal(health.problems.length, 2);
  assert.match(health.problems.join("|"), /project not reachable/);
  assert.match(health.problems.join("|"), /deployments query failed/);
  assert.ok(!JSON.stringify(health).includes(TOKEN));
});

function snapshotRoute(call) {
  if (call.path !== "/v7/deployments") return healthyRoute(call);
  if (call.query.projectId === "prj_web-app") {
    return deploymentsPage([
      deployment("2026-11-17T10:00:00Z"),
      deployment("2026-11-05T10:00:00Z", "ERROR"),
      deployment("2026-10-20T10:00:00Z", "CANCELED"),
      deployment("2026-10-02T10:00:00Z", "ERROR"),
      deployment("2026-10-01T00:00:00Z", "ERROR"),
      deployment("2026-12-01T00:00:00Z"),
    ]);
  }
  return deploymentsPage([]);
}

test("source_snapshot counts deployments and failed deployments per month per project", async () => {
  const ctx = makeContext(snapshotRoute);
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(snapshot.period.from, "2026-10-01T00:00:00.000Z");
  assert.equal(snapshot.period.to, "2026-11-18T23:59:59.000Z");
  assert.equal(snapshot.rawRef, null);
  assert.equal(snapshot.series.length, 12);
  const find = (metric, project) => snapshot.series.find((s) => s.metric === metric && s.dimensions.project === project);
  assert.deepEqual(find("deployments", "alpha").dimensions, { project: "alpha", vercelProject: "web-app" });
  assert.equal(find("deployments", "alpha").unit, "deployments");
  assert.deepEqual(find("deployments", "alpha").points, [
    { from: "2026-10-01", to: "2026-10-31", value: 3, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 2, completeness: "partial" },
  ]);
  assert.deepEqual(find("failed_deployments", "alpha").points.map((p) => p.value), [2, 1]);
  assert.deepEqual(find("deployments", "beta").points.map((p) => [p.value, p.completeness]), [
    [0, "complete"],
    [0, "partial"],
  ]);
  assert.deepEqual(snapshot.notes, []);
  const keys = snapshot.series.map((s) => `${s.dimensions.project}|${s.dimensions.vercelProject}|${s.metric}`);
  assert.deepEqual(keys, [...keys].sort());
  const listing = ctx.calls.find((call) => call.path === "/v7/deployments");
  assert.equal(listing.query.since, String(Date.parse("2026-10-01T00:00:00.000Z")));
  assert.equal(listing.query.until, String(Date.parse("2026-11-18T23:59:59.999Z")));
  assert.ok(ctx.calls.every((call) => call.method === "GET"));
});

test("source_snapshot marks a clipped past month as partial", async () => {
  const ctx = makeContext(snapshotRoute, { projects: [{ key: "web-app", project: "alpha" }] });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-05", to: "2026-10-31" }, NOW);
  assert.equal(snapshot.series.find((s) => s.metric === "deployments").points[0].completeness, "partial");
  assert.equal(snapshot.series.find((s) => s.metric === "deployments").points[0].value, 1);
});

test("source_snapshot truncation turns the months it did not reach into unknown, never zero", async () => {
  const ctx = makeContext(
    (call, n) => {
      if (call.path !== "/v7/deployments") return healthyRoute(call);
      const day = new Date(Date.parse("2026-11-17T10:00:00Z") - (n - 2) * 86400000).toISOString();
      return deploymentsPage([deployment(day)], 5000 + n);
    },
    { projects: [{ key: "web-app", project: "alpha" }] }
  );
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-08-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const deployments = snapshot.series.find((s) => s.metric === "deployments");
  assert.deepEqual(
    deployments.points.map((p) => [p.from, p.value === null ? null : "n", p.completeness]),
    [
      ["2026-08-01", null, "unknown"],
      ["2026-09-01", "n", "partial"],
      ["2026-10-01", "n", "complete"],
      ["2026-11-01", "n", "partial"],
    ]
  );
  assert.ok(snapshot.notes.some((note) => /deployment list truncated after 50 pages/.test(note)));
  assert.equal(ctx.calls.filter((call) => call.path === "/v7/deployments").length, 50);
});

test("source_snapshot reports project and deployment failures as unknown points with redacted notes", async () => {
  const missing = makeContext((call) => (call.path.startsWith("/v9/projects/") ? vercelFail(404, "Project not found", { code: "not_found" }) : healthyRoute(call)));
  const a = await collectSourceSnapshot(missing, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(a);
  assert.ok(a.series.every((s) => s.points.every((p) => p.value === null && p.completeness === "unknown")));
  assert.equal(a.notes.filter((note) => /deployments query failed/.test(note)).length, 2);

  const rateLimited = makeContext((call) =>
    call.path === "/v7/deployments" ? vercelFail(429, `slow ${TOKEN}`, { code: "rate_limited" }) : healthyRoute(call)
  );
  const b = await collectSourceSnapshot(rateLimited, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assert.ok(b.series.every((s) => s.points.every((p) => p.value === null)));
  assert.ok(!JSON.stringify(b).includes(TOKEN));
  assert.equal(rateLimited.calls.filter((call) => call.path === "/v7/deployments").length, 6);
  assert.deepEqual(rateLimited.delays.slice(0, 2), [5000, 10000]);
});

test("source_snapshot makes every period unknown when a deployment has no readable creation time", async () => {
  const ctx = makeContext(
    (call) =>
      call.path === "/v7/deployments"
        ? json({ deployments: [{ uid: "x", created: "n/a" }, deployment("2026-10-10T00:00:00Z")] })
        : healthyRoute(call),
    { projects: [{ key: "web-app", project: "alpha" }] }
  );
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.ok(snapshot.notes.some((note) => /1 deployments without a readable creation time, every month is unknown/.test(note)));
  for (const series of snapshot.series) {
    assert.ok(series.points.every((point) => point.value === null && point.completeness === "unknown"), series.metric);
  }
});

test("a deployment listing where no item is readable is an unrecognized response in health and snapshot", async () => {
  const route = (call) => (call.path === "/v7/deployments" ? json({ deployments: [{ uid: "x" }, { created: "n/a" }] }) : healthyRoute(call));
  const health = await collectSourceHealth(makeContext(route), NOW);
  assert.equal(health.details["project.web-app.deploymentsOk"], false);
  assert.match(health.details["project.web-app.deploymentsError"], /unrecognized response shape \(deployments\)/);
  assert.equal(health.ok, false);
  const snapshot = await collectSourceSnapshot(makeContext(route, { projects: [{ key: "web-app", project: "alpha" }] }), { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.ok(snapshot.notes.some((note) => /deployments query failed: unrecognized response shape \(deployments\)/.test(note)));
});

test("source_snapshot revision is stable for equal data and changes with the data", async () => {
  const first = await collectSourceSnapshot(makeContext(snapshotRoute), { from: "2026-10-01", to: "2026-11-18" }, NOW);
  const later = await collectSourceSnapshot(
    makeContext(snapshotRoute),
    { from: "2026-10-01", to: "2026-11-18" },
    new Date("2026-11-18T18:00:00Z")
  );
  assert.equal(first.revision, later.revision);
  const changed = await collectSourceSnapshot(
    makeContext((call) => (call.path === "/v7/deployments" ? deploymentsPage([deployment("2026-11-02T00:00:00Z")]) : healthyRoute(call))),
    { from: "2026-10-01", to: "2026-11-18" },
    NOW
  );
  assert.notEqual(first.revision, changed.revision);
});

test("source_snapshot rejects an invalid range and handles no configured projects", async () => {
  const ctx = makeContext(snapshotRoute);
  await assert.rejects(collectSourceSnapshot(ctx, { from: "2026-11-18", to: "2026-10-01" }, NOW), /before from/);
  assert.equal(ctx.calls.length, 0);
  const empty = makeContext(snapshotRoute, { projects: [] });
  const snapshot = await collectSourceSnapshot(empty, { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.deepEqual(snapshot.series, []);
  assert.deepEqual(snapshot.notes, []);
});

function withTokenMetadata(body, status = 200) {
  return (call) => {
    if (call.path === "/v5/user/tokens/current") {
      return status === 200 ? json(body) : vercelFail(status, "metadata unavailable", { code: "forbidden" });
    }
    return healthyRoute(call);
  };
}

test("source_health uses the token expiry from the metadata endpoint when it answers expiresAt", async () => {
  const soon = Date.parse("2026-11-25T12:00:00Z");
  const expiring = await collectSourceHealth(makeContext(withTokenMetadata({ token: { id: "t1", expiresAt: soon } })), NOW);
  assertHealthShape(expiring);
  assert.deepEqual(expiring.credential, { state: "expiring", expiresAt: "2026-11-25T12:00:00.000Z" });
  assert.equal(expiring.details["token.expiryKnown"], true);
  assert.equal(expiring.ok, true);
  const far = await collectSourceHealth(makeContext(withTokenMetadata({ token: { expiresAt: Date.parse("2027-06-01T00:00:00Z") } })), NOW);
  assert.deepEqual(far.credential, { state: "valid", expiresAt: "2027-06-01T00:00:00.000Z" });
  const flat = await collectSourceHealth(makeContext(withTokenMetadata({ expiresAt: "2027-06-01T00:00:00Z" })), NOW);
  assert.equal(flat.credential.expiresAt, "2027-06-01T00:00:00.000Z");
  const past = await collectSourceHealth(makeContext(withTokenMetadata({ token: { expiresAt: Date.parse("2026-11-01T00:00:00Z") } })), NOW);
  assert.equal(past.credential.state, "expired");
});

test("source_health keeps expiresAt null when the metadata endpoint is unavailable or has no expiry", async () => {
  for (const status of [404, 403, 500]) {
    const health = await collectSourceHealth(makeContext(withTokenMetadata(null, status)), NOW);
    assert.deepEqual(health.credential, { state: "valid", expiresAt: null });
    assert.equal(health.details["token.expiryKnown"], false);
    assert.equal(health.ok, true);
  }
  for (const body of [{ token: { id: "t1" } }, { token: { expiresAt: null } }, { token: { expiresAt: "not a date" } }]) {
    const health = await collectSourceHealth(makeContext(withTokenMetadata(body)), NOW);
    assert.deepEqual(health.credential, { state: "valid", expiresAt: null });
    assert.equal(health.details["token.expiryKnown"], false);
  }
});

test("a body read failure never leaks the token into health details or snapshot notes", async () => {
  const leaky = (call) => {
    if (call.path === "/v7/deployments") {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: async () => {
          throw new Error(`stream reset with Bearer ${TOKEN}`);
        },
      };
    }
    return healthyRoute(call);
  };
  const health = await collectSourceHealth(makeContext(leaky), NOW);
  assert.ok(JSON.stringify(health.details).includes("network error"));
  assert.ok(!JSON.stringify(health).includes(TOKEN));
  const snapshot = await collectSourceSnapshot(makeContext(leaky), { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /network error/.test(note)));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
});
