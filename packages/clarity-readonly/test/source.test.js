import assert from "node:assert/strict";
import test from "node:test";
import { collectSourceHealth, collectSourceSnapshot, WINDOW_NOTE } from "../src/source.js";
import {
  assertHealthShape,
  assertSnapshotShape,
  json,
  makeConfig,
  makeContext,
  makeFs,
  STATE_FILE,
  TOKEN_A,
  TOKEN_B,
} from "./helpers.js";

function seed(projects) {
  return makeFs({ [STATE_FILE]: JSON.stringify({ projects }) });
}

function entryFor(sessions, devices = { PC: sessions }, collectedAt = "2026-11-18T02:00:00.000Z") {
  return {
    collectedAt,
    window: "last-24h",
    totals: { sessions, users: sessions - 1, scroll_depth_avg: 50, dead_clicks: null },
    devices,
  };
}

test("source_health collects once per day per project and reports the contract shape", async () => {
  const ctx = makeContext();
  const now = ctx.clock.now();
  const health = await collectSourceHealth(ctx, now);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.equal(health.credential.state, "valid");
  assert.deepEqual(health.coverage, { from: "2026-11-17", to: "2026-11-17" });
  assert.equal(health.latestDataAt, "2026-11-18T12:00:00.000Z");
  assert.equal(health.details["project.indigo.requestsToday"], 2);
  assert.equal(health.details["project.indigo.budgetLeft"], 4);
  assert.equal(health.details["project.indigo.lastCollectedDay"], "2026-11-18");
  assert.equal(health.details["project.indigo.tokenVerified"], true);
  assert.equal(health.details["project.indigo.collection"], "collected");
  assert.equal(ctx.calls.length, 4);
  const second = await collectSourceHealth(ctx, now);
  assert.equal(second.details["project.indigo.collection"], "already_collected");
  assert.equal(second.details["project.indigo.requestsToday"], 2);
  assert.equal(ctx.calls.length, 4);
  assert.doesNotMatch(JSON.stringify(health), new RegExp(`${TOKEN_A}|${TOKEN_B}`));
});

test("source_health flags a rejected token as expired and keeps error redacted", async () => {
  const ctx = makeContext({
    route: (call) => (call.headers.Authorization.includes(TOKEN_A) ? json({ message: `denied ${TOKEN_A}` }, { status: 401 }) : json([])),
  });
  const health = await collectSourceHealth(ctx, ctx.clock.now());
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "expired");
  assert.equal(health.problems.length, 1);
  assert.match(health.problems[0], /indigo\/alpha: collection failed: HTTP 401/);
  assert.doesNotMatch(JSON.stringify(health), new RegExp(TOKEN_A));
  assert.equal(health.details["project.indigo.tokenVerified"], false);
  assert.match(health.details["project.indigo.lastError"], /HTTP 401/);
});

test("source_health reports a rejected token seen by an earlier call even when collection is skipped", async () => {
  const fs = seed({
    indigo: {
      lastCollectedDay: "2026-11-18",
      lastAttempt: { at: "2026-11-18T10:00:00.000Z", ok: false, status: 403, error: "HTTP 403: forbidden" },
      history: { "2026-11-17": entryFor(10) },
    },
    "ridge-line": { lastCollectedDay: "2026-11-18" },
  });
  const ctx = makeContext({ fs });
  const health = await collectSourceHealth(ctx, ctx.clock.now());
  assert.equal(health.credential.state, "expired");
  assert.match(health.problems[0], /token rejected: HTTP 403/);
  assert.equal(ctx.calls.length, 0);
});

test("source_health reports an exhausted budget as a problem with cached coverage intact", async () => {
  const fs = seed({
    indigo: { ledger: { day: "2026-11-18", count: 6 }, history: { "2026-11-10": entryFor(5), "2026-11-12": entryFor(6) } },
    "ridge-line": { lastCollectedDay: "2026-11-18" },
  });
  const ctx = makeContext({ fs });
  const health = await collectSourceHealth(ctx, ctx.clock.now());
  assert.equal(health.ok, false);
  assert.match(health.problems[0], /budget exhausted before today's collection/);
  assert.deepEqual(health.coverage, { from: "2026-11-10", to: "2026-11-12" });
  assert.equal(health.details["project.indigo.budgetLeft"], 0);
  assert.equal(ctx.calls.length, 0);
});

test("source_health without any data has null coverage and latestDataAt", async () => {
  const ctx = makeContext({ route: () => json({ message: "down" }, { status: 500 }), config: makeConfig({ projects: [makeConfig().projects[0]] }) });
  const health = await collectSourceHealth(ctx, ctx.clock.now());
  assert.deepEqual(health.coverage, { from: null, to: null });
  assert.equal(health.latestDataAt, null);
  assert.equal(health.credential.state, "unknown");
  assert.equal(health.details["project.indigo.tokenVerified"], false);
});

test("a project without a token is unknown with a problem and makes no call", async () => {
  const projects = [{ ...makeConfig().projects[0], token: "" }];
  const ctx = makeContext({ config: makeConfig({ projects }) });
  const health = await collectSourceHealth(ctx, ctx.clock.now());
  assertHealthShape(health);
  assert.equal(health.credential.state, "unknown");
  assert.equal(health.ok, false);
  assert.deepEqual(health.problems, ["indigo/alpha: token missing"]);
  assert.equal(ctx.calls.length, 0);
});

test("credential.state is always one of valid, expiring, expired, unknown", async () => {
  const states = new Set();
  const scenarios = [
    makeContext(),
    makeContext({ route: () => json({ message: "x" }, { status: 401 }) }),
    makeContext({ route: () => json({ message: "x" }, { status: 500 }) }),
    makeContext({ config: makeConfig({ projects: [{ ...makeConfig().projects[0], token: "" }] }) }),
  ];
  for (const ctx of scenarios) {
    const health = await collectSourceHealth(ctx, ctx.clock.now());
    assertHealthShape(health);
    states.add(health.credential.state);
  }
  assert.deepEqual([...states].sort(), ["expired", "unknown", "valid"]);
});

test("source_snapshot builds daily series with unknown for days without history", async () => {
  const ctx = makeContext();
  ctx.clock.set("2026-11-18T03:00:00Z");
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-15", to: "2026-11-18" }, ctx.clock.now());
  assertSnapshotShape(snapshot);
  const sessions = snapshot.series.find(
    (series) => series.metric === "sessions" && series.dimensions.clarityProject === "indigo" && !series.dimensions.device
  );
  assert.deepEqual(sessions.points, [
    { from: "2026-11-15", to: "2026-11-15", value: null, completeness: "unknown" },
    { from: "2026-11-16", to: "2026-11-16", value: null, completeness: "unknown" },
    { from: "2026-11-17", to: "2026-11-17", value: 1200, completeness: "complete" },
    { from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" },
  ]);
  assert.equal(sessions.dimensions.project, "alpha");
  assert.deepEqual(
    new Set(snapshot.series.filter((series) => !series.dimensions.device).map((series) => series.metric)),
    new Set([
      "sessions", "users", "bot_sessions", "pages_per_session", "scroll_depth_avg", "engagement_time_active",
      "dead_clicks", "rage_clicks", "quick_backs", "excessive_scrolls", "script_errors", "error_clicks",
    ])
  );
  const byMetric = (metric) =>
    snapshot.series.find((series) => series.metric === metric && series.dimensions.clarityProject === "ridge-line" && !series.dimensions.device);
  assert.equal(byMetric("rage_clicks").points[2].value, 7);
  assert.equal(byMetric("scroll_depth_avg").points[2].value, 55.5);
  assert.equal(snapshot.range.from, "2026-11-15");
  assert.ok(snapshot.notes.includes(WINDOW_NOTE));
  assert.equal(ctx.calls.length, 4);
});

test("a window collected after the first 6 local hours is partial, within them complete", async () => {
  const late = makeContext();
  const lateSnapshot = await collectSourceSnapshot(late, { from: "2026-11-17", to: "2026-11-17" }, late.clock.now());
  assert.ok(lateSnapshot.series.every((series) => series.points[0].completeness === "partial" || series.points[0].completeness === "unknown"));
  assert.ok(lateSnapshot.series.some((series) => series.points[0].completeness === "partial"));
  const early = makeContext();
  early.clock.set("2026-11-18T05:59:00Z");
  const earlySnapshot = await collectSourceSnapshot(early, { from: "2026-11-17", to: "2026-11-17" }, early.clock.now());
  assert.ok(earlySnapshot.series.some((series) => series.points[0].completeness === "complete"));
  const edge = makeContext();
  edge.clock.set("2026-11-18T06:00:00Z");
  const edgeSnapshot = await collectSourceSnapshot(edge, { from: "2026-11-17", to: "2026-11-17" }, edge.clock.now());
  assert.ok(edgeSnapshot.series.every((series) => series.points[0].completeness !== "complete"));
});

test("the 6 hour rule uses the configured timezone", async () => {
  const ctx = makeContext({ config: makeConfig({ timezone: "America/Sao_Paulo" }) });
  ctx.clock.set("2026-11-18T10:00:00Z");
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-17" }, ctx.clock.now());
  assert.ok(snapshot.series.every((series) => series.points[0].completeness !== "complete"));
  const early = makeContext({ config: makeConfig({ timezone: "America/Sao_Paulo" }) });
  early.clock.set("2026-11-18T07:00:00Z");
  const earlySnapshot = await collectSourceSnapshot(early, { from: "2026-11-17", to: "2026-11-17" }, early.clock.now());
  assert.ok(earlySnapshot.series.some((series) => series.points[0].completeness === "complete"));
});

test("entries without a usable collection time are never complete", async () => {
  const fs = seed({
    indigo: { lastCollectedDay: "2026-11-18", history: { "2026-11-16": { totals: { sessions: 3 }, devices: null } } },
    "ridge-line": { lastCollectedDay: "2026-11-18" },
  });
  const ctx = makeContext({ fs });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-16" }, ctx.clock.now());
  const sessions = snapshot.series.find((series) => series.metric === "sessions" && series.dimensions.clarityProject === "indigo");
  assert.equal(sessions.points[0].completeness, "partial");
});

test("source_snapshot exposes the device breakdown as a dimension", async () => {
  const ctx = makeContext();
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-17" }, ctx.clock.now());
  const devices = snapshot.series.filter((series) => series.dimensions.device && series.dimensions.clarityProject === "indigo");
  assert.deepEqual(devices.map((series) => series.dimensions.device), ["Mobile", "PC", "Tablet"]);
  assert.ok(devices.every((series) => series.metric === "sessions" && series.unit === "sessions"));
  assert.equal(devices.find((series) => series.dimensions.device === "PC").points[0].value, 700);
});

test("device series report 0 only when the breakdown was captured, unknown otherwise", async () => {
  const fs = seed({
    indigo: {
      lastCollectedDay: "2026-11-18",
      history: { "2026-11-16": entryFor(10, { PC: 10 }), "2026-11-17": entryFor(5, null), "2026-11-15": entryFor(4, { Mobile: 4 }) },
    },
    "ridge-line": { lastCollectedDay: "2026-11-18" },
  });
  const ctx = makeContext({ fs });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-15", to: "2026-11-17" }, ctx.clock.now());
  const series = (device) =>
    snapshot.series.find((item) => item.dimensions.device === device && item.dimensions.clarityProject === "indigo");
  assert.deepEqual(series("PC").points.map((point) => point.value), [0, 10, null]);
  assert.deepEqual(series("Mobile").points.map((point) => point.value), [4, 0, null]);
  assert.equal(series("PC").points[2].completeness, "unknown");
});

test("a device row that failed to parse is unknown, a device absent from a parsed response is 0", async () => {
  const fs = seed({
    indigo: {
      lastCollectedDay: "2026-11-18",
      history: { "2026-11-16": entryFor(10, { PC: 10, Mobile: null }), "2026-11-17": entryFor(5, { PC: 5 }) },
    },
    "ridge-line": { lastCollectedDay: "2026-11-18" },
  });
  const ctx = makeContext({ fs });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-17" }, ctx.clock.now());
  const series = (device) =>
    snapshot.series.find((item) => item.dimensions.device === device && item.dimensions.clarityProject === "indigo");
  assert.deepEqual(series("Mobile").points.map((point) => point.value), [null, 0]);
  assert.deepEqual(series("Mobile").points.map((point) => point.completeness), ["unknown", "complete"]);
  assert.deepEqual(series("PC").points.map((point) => point.value), [10, 5]);
});

test("today's entry is partial and null metrics stay unknown", async () => {
  const fs = seed({
    indigo: { lastCollectedDay: "2026-11-18", history: { "2026-11-18": entryFor(30), "2026-11-17": entryFor(20) } },
    "ridge-line": { lastCollectedDay: "2026-11-18" },
  });
  const ctx = makeContext({ fs });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-18" }, ctx.clock.now());
  const find = (metric) => snapshot.series.find((series) => series.metric === metric && series.dimensions.clarityProject === "indigo" && !series.dimensions.device);
  assert.deepEqual(find("sessions").points.map((point) => point.completeness), ["complete", "partial"]);
  assert.deepEqual(find("dead_clicks").points.map((point) => point.value), [null, null]);
  assert.deepEqual(find("dead_clicks").points.map((point) => point.completeness), ["unknown", "unknown"]);
  assert.equal(ctx.calls.length, 0);
});

test("source_snapshot notes collection problems and empty ranges, sorted and stable revision", async () => {
  const ctx = makeContext({ route: () => json({ message: "down" }, { status: 500 }) });
  const first = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-18" }, ctx.clock.now());
  assertSnapshotShape(first);
  assert.ok(first.notes.some((note) => /indigo\/alpha: collection failed/.test(note)));
  assert.ok(first.notes.some((note) => /ridge-line\/beta: no stored history/.test(note)));
  assert.ok(first.series.every((series) => series.points.every((point) => point.value === null)));
  const keys = first.series.map((series) => `${series.dimensions.clarityProject}|${series.metric}`);
  assert.deepEqual(keys, [...keys].sort());
  ctx.clock.advanceHours(1);
  const second = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-18" }, ctx.clock.now());
  assert.equal(second.revision, first.revision);
  assert.notEqual(second.generatedAt, first.generatedAt);
});

test("source_snapshot notes budget exhaustion and device failures", async () => {
  const fs = seed({ indigo: { ledger: { day: "2026-11-18", count: 6 } } });
  const ctx = makeContext({
    fs,
    route: (call) => (call.query.dimension1 === "Device" ? json({ message: "x" }, { status: 500 }) : json([])),
  });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-17" }, ctx.clock.now());
  assert.ok(snapshot.notes.some((note) => /indigo\/alpha: daily request budget exhausted/.test(note)));
  assert.ok(snapshot.notes.some((note) => /ridge-line\/beta: device breakdown unavailable/.test(note)));
});

test("revision changes when the published content changes", async () => {
  const ctx = makeContext();
  const before = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-17" }, ctx.clock.now());
  const other = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-17" }, ctx.clock.now());
  assert.notEqual(before.revision, other.revision);
});

test("source_snapshot rejects invalid ranges", async () => {
  const ctx = makeContext();
  await assert.rejects(collectSourceSnapshot(ctx, { from: "2026-11-18", to: "2026-11-01" }, ctx.clock.now()), /before from/);
  assert.equal(ctx.calls.length, 0);
});
