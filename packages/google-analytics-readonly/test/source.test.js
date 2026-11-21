import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot, LAG_DAYS, MAX_SNAPSHOT_MONTHS } from "../src/source.js";
import { createEnv, jsonResponse, reportRows, TEST_KEYS, TEST_TOKEN } from "./helpers.js";

const SNAPSHOT_METRIC_ORDER = [
  "activeUsers",
  "sessions",
  "newUsers",
  "keyEvents",
  "engagedSessions",
  "screenPageViews",
  "engagementRate",
  "averageSessionDuration",
];

function monthlyApi(call) {
  const property = call.url.match(/properties\/(\d+):/)[1];
  const base = property === "111111111" ? 1 : 2;
  const names = call.body.dimensions.map((dimension) => dimension.name);
  assert.deepEqual(call.body.metrics.map((metric) => metric.name), SNAPSHOT_METRIC_ORDER);
  if (names.length === 1) {
    return reportRows([
      [["202609"], [100 * base, 200 * base, 50 * base, 5 * base, 150 * base, 400 * base, 0.5, 90]],
      [["202610"], [110 * base, 210 * base, 55 * base, 6 * base, 160 * base, 420 * base, 0.6, 95]],
      [["202611"], [30 * base, 60 * base, 10 * base, 1 * base, 40 * base, 100 * base, 0.4, 80]],
    ]);
  }
  return reportRows([
    [["202610", "Organic Search"], [70, 120, 30, 4]],
    [["202610", "Direct"], [40, 90, 25, 2]],
    [["202611", "Direct"], [9, 12, 3, 0]],
  ]);
}

function pick(snapshot, metric, project, channel) {
  return snapshot.series.find(
    (series) => series.metric === metric && series.dimensions.project === project && series.dimensions.channel === channel
  );
}

test("source_snapshot returns the contract v1 shape with monthly series per property", async () => {
  const env = createEnv({ api: async (call) => monthlyApi(call) });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-11-18" });
  assert.deepEqual(Object.keys(snapshot).sort(), ["contractVersion", "generatedAt", "notes", "period", "rawRef", "revision", "series"]);
  assert.equal(snapshot.contractVersion, 1);
  assert.equal(snapshot.generatedAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual(snapshot.period, { from: "2026-09-01T00:00:00.000Z", to: "2026-11-18T23:59:59.000Z" });
  assert.equal(snapshot.rawRef, null);
  assert.match(snapshot.revision, /^[0-9a-f]{64}$/);
  assert.equal(snapshot.series.length, 16);
  assert.deepEqual(
    snapshot.series.map((series) => `${series.dimensions.project}:${series.metric}`),
    ["acme-site", "globex-app"].flatMap((project) =>
      [
        "activeUsers",
        "averageSessionDuration",
        "engagedSessions",
        "engagementRate",
        "keyEvents",
        "newUsers",
        "screenPageViews",
        "sessions",
      ].map((metric) => `${project}:${metric}`)
    )
  );
  const active = pick(snapshot, "activeUsers", "acme-site");
  assert.equal(active.unit, "users");
  assert.deepEqual(active.dimensions, { project: "acme-site" });
  assert.deepEqual(active.points, [
    { from: "2026-09-01", to: "2026-09-30", value: 100, completeness: "complete" },
    { from: "2026-10-01", to: "2026-10-31", value: 110, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 30, completeness: "partial" },
  ]);
  assert.equal(pick(snapshot, "sessions", "globex-app").points[1].value, 420);
  assert.equal(pick(snapshot, "sessions", "acme-site").unit, "sessions");
  assert.equal(pick(snapshot, "newUsers", "acme-site").unit, "users");
  assert.equal(pick(snapshot, "keyEvents", "acme-site").unit, "events");
  assert.equal(pick(snapshot, "engagedSessions", "acme-site").unit, "sessions");
  assert.equal(pick(snapshot, "screenPageViews", "acme-site").unit, "views");
  assert.equal(pick(snapshot, "engagementRate", "acme-site").unit, "ratio");
  assert.equal(pick(snapshot, "averageSessionDuration", "acme-site").unit, "seconds");
  assert.deepEqual(pick(snapshot, "engagementRate", "acme-site").points.map((point) => point.value), [0.5, 0.6, 0.4]);
  assert.deepEqual(pick(snapshot, "engagedSessions", "globex-app").points.map((point) => point.value), [300, 320, 80]);
  assert.equal(env.apiCalls.length, 2);
  assert.equal(env.apiCalls[0].body.dimensions[0].name, "yearMonth");
  assert.deepEqual(env.apiCalls[0].body.dateRanges, [{ startDate: "2026-09-01", endDate: "2026-11-18" }]);
  for (const series of snapshot.series) {
    for (const point of series.points) {
      assert.ok(["complete", "partial", "unknown"].includes(point.completeness));
      assert.ok(point.value === null || typeof point.value === "number");
    }
  }
});

test("source_snapshot is deterministic: same data gives the same revision, changed data a new one", async () => {
  const env = createEnv({ api: async (call) => monthlyApi(call) });
  const first = await collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-11-18" });
  env.clock.time = new Date("2026-11-18T18:00:00Z");
  const second = await collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-11-18" });
  assert.equal(first.revision, second.revision);
  assert.notEqual(first.generatedAt, second.generatedAt);
  const changed = createEnv({
    api: async (call) => {
      const data = monthlyApi(call);
      data.rows[0].metricValues[0].value = "999";
      return data;
    },
  });
  const third = await collectSourceSnapshot(changed.ctx, { from: "2026-09-01", to: "2026-11-18" });
  assert.notEqual(first.revision, third.revision);
});

test("months without rows are null with unknown completeness, never zero", async () => {
  const env = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    api: async () => reportRows([[["202610"], [110, 210, 55, 6]]]),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-11-18" });
  const points = pick(snapshot, "sessions", "acme-site").points;
  assert.deepEqual(points.map((point) => [point.value, point.completeness]), [
    [null, "unknown"],
    [210, "complete"],
    [null, "unknown"],
  ]);
});

test("a property with no rows at all adds a note and keeps null series", async () => {
  const env = createEnv({ properties: [{ id: "111111111", project: "acme-site" }], api: async () => ({}) });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(snapshot.series.length, 8);
  assert.ok(snapshot.notes.some((note) => /acme-site \(111111111\): no rows returned/.test(note)));
  assert.ok(snapshot.series.every((series) => series.points.every((point) => point.value === null)));
});

test("a clipped first month is partial because it does not cover the whole month", async () => {
  const env = createEnv({ properties: [{ id: "111111111", project: "acme-site" }], api: async (call) => monthlyApi(call) });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-15", to: "2026-11-18" });
  const points = pick(snapshot, "activeUsers", "acme-site").points;
  assert.equal(points[0].from, "2026-10-15");
  assert.equal(points[0].completeness, "partial");
});

test("the last day boundary is partial while the lag applies", async () => {
  const env = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    start: "2026-11-01T08:00:00Z",
    api: async (call) => monthlyApi(call),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(pick(snapshot, "activeUsers", "acme-site").points[0].completeness, "partial");
  env.clock.time = new Date("2026-11-03T08:00:00Z");
  const later = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(pick(later, "activeUsers", "acme-site").points[0].completeness, "complete");
});

test("a failing property gets null series and a redacted note while others still succeed", async () => {
  const env = createEnv({
    api: async (call) =>
      call.url.includes("222222222")
        ? jsonResponse(403, { error: { status: "PERMISSION_DENIED", message: `denied Bearer ${TEST_TOKEN}` } })
        : monthlyApi(call),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-11-18" });
  assert.equal(snapshot.series.length, 16);
  assert.equal(pick(snapshot, "activeUsers", "acme-site").points[0].value, 100);
  assert.ok(pick(snapshot, "activeUsers", "globex-app").points.every((point) => point.value === null && point.completeness === "unknown"));
  const note = snapshot.notes.find((entry) => entry.startsWith("globex-app"));
  assert.equal(note, "globex-app (222222222): report failed (permission denied (runReport))");
  assert.ok(!note.includes(TEST_TOKEN));
});

test("channel breakdown is off by default and adds channel series when enabled", async () => {
  const off = createEnv({ properties: [{ id: "111111111", project: "acme-site" }], api: async (call) => monthlyApi(call) });
  assert.equal((await collectSourceSnapshot(off.ctx, { from: "2026-09-01", to: "2026-11-18" })).series.length, 8);
  assert.equal(off.apiCalls.length, 1);

  const on = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    snapshotChannels: true,
    api: async (call) => monthlyApi(call),
  });
  const snapshot = await collectSourceSnapshot(on.ctx, { from: "2026-09-01", to: "2026-11-18" });
  assert.equal(on.apiCalls.length, 2);
  assert.deepEqual(on.apiCalls[1].body.dimensions.map((dimension) => dimension.name), ["yearMonth", "sessionDefaultChannelGroup"]);
  assert.equal(snapshot.series.length, 24);
  const direct = pick(snapshot, "sessions", "acme-site", "Direct");
  assert.deepEqual(direct.dimensions, { project: "acme-site", channel: "Direct" });
  assert.deepEqual(direct.points.map((point) => point.value), [null, 90, 12]);
  assert.equal(pick(snapshot, "sessions", "acme-site", "Organic Search").points[1].value, 120);
  assert.equal(pick(snapshot, "sessions", "acme-site").points[1].value, 210);
});

test("an empty channel name is labelled and a channel failure keeps the base series", async () => {
  const labelled = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    snapshotChannels: true,
    api: async (call) => (call.body.dimensions.length === 1 ? monthlyApi(call) : reportRows([[["202610", ""], [1, 2, 3, 4]]])),
  });
  const snapshot = await collectSourceSnapshot(labelled.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.ok(pick(snapshot, "sessions", "acme-site", "(not set)"));

  const failing = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    snapshotChannels: true,
    api: async (call) => (call.body.dimensions.length === 1 ? monthlyApi(call) : jsonResponse(400, { error: { message: "bad dimension" } })),
  });
  const partial = await collectSourceSnapshot(failing.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(partial.series.length, 8);
  assert.ok(partial.notes.some((note) => /channels breakdown failed \(bad request \(runReport\)\)/.test(note)));
  assert.ok(!JSON.stringify(partial.notes).includes("bad dimension"));
});

test("snapshot notes carry API sampling hints per property and invalid months are ignored", async () => {
  const env = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    snapshotChannels: true,
    api: async (call) => ({
      ...reportRows([[[call.body.dimensions.length === 1 ? "bad" : "202610", "Direct"].slice(0, call.body.dimensions.length), [1, 2, 3, 4]]]),
      metadata: { samplingMetadatas: [{}] },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.ok(snapshot.notes.some((note) => /acme-site \(111111111\): The report was sampled/.test(note)));
  assert.ok(snapshot.notes.some((note) => /acme-site \(111111111\) channels: The report was sampled/.test(note)));
  assert.ok(pick(snapshot, "sessions", "acme-site").points.every((point) => point.value === null));
});

test("snapshot rejects bad ranges and oversized spans before any API call", async () => {
  const env = createEnv();
  await assert.rejects(collectSourceSnapshot(env.ctx, { from: "2026-11-02", to: "2026-11-01" }), /before from/);
  await assert.rejects(collectSourceSnapshot(env.ctx, { from: "x", to: "2026-11-01" }), /from must be an ISO date/);
  await assert.rejects(
    collectSourceSnapshot(env.ctx, { from: "2022-01-01", to: "2026-11-01" }),
    new RegExp(`maximum is ${MAX_SNAPSHOT_MONTHS}`)
  );
  assert.equal(env.apiCalls.length, 0);
});

test("source_health reports a healthy source with the contract shape", async () => {
  const env = createEnv({
    api: async () =>
      reportRows([
        [["20261115"], [10]],
        [["20261116"], [12]],
        [["20261117"], [0]],
      ]),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.contractVersion, 1);
  assert.equal(health.ok, true);
  assert.equal(health.checkedAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual(health.credential, { state: "valid", expiresAt: null });
  assert.equal(health.latestDataAt, "2026-11-16");
  assert.deepEqual(health.coverage, { from: null, to: "2026-11-16" });
  assert.deepEqual(health.problems, []);
  assert.equal(health.details.serviceAccount, "reader@acme-demo.iam.gserviceaccount.com");
  assert.equal(health.details.propertyCount, 2);
  assert.equal(health.details.tokenOk, true);
  assert.equal(health.details["acme-site.reportOk"], true);
  assert.equal(health.details["acme-site.latestDataDay"], "2026-11-16");
  assert.equal(health.details["globex-app.propertyId"], "222222222");
  for (const value of Object.values(health.details)) {
    assert.ok(["string", "number", "boolean"].includes(typeof value) || value === null);
  }
  const body = env.apiCalls[0].body;
  assert.deepEqual(body.dateRanges, [{ startDate: "2026-11-11", endDate: "2026-11-18" }]);
  assert.deepEqual(body.metrics, [{ name: "activeUsers" }]);
  assert.deepEqual(body.dimensions, [{ name: "date" }]);
});

test("source_health with no recent data is ok with a null latestDataAt", async () => {
  const env = createEnv({ api: async () => ({}) });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, true);
  assert.equal(health.latestDataAt, null);
  assert.deepEqual(health.coverage, { from: null, to: null });
});

test("source_health flags a 403 property with the grant hint and keeps checking the others", async () => {
  const env = createEnv({
    api: async (call) =>
      call.url.includes("111111111")
        ? jsonResponse(403, { error: { status: "PERMISSION_DENIED", message: "no access" } })
        : reportRows([[["20261117"], [5]]]),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "valid");
  assert.equal(health.latestDataAt, "2026-11-17");
  assert.equal(health.details["acme-site.reportOk"], false);
  assert.equal(health.details["acme-site.errorStatus"], 403);
  assert.equal(health.details["globex-app.reportOk"], true);
  assert.equal(health.problems.length, 1);
  assert.match(health.problems[0], /acme-site \(111111111\): report failed \(permission denied \(runReport\)\), grant the service account reader@acme-demo\.iam\.gserviceaccount\.com the Viewer role on the property$/);
});

test("source_health without a status code reports no status and no hint", async () => {
  const env = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    api: async () => {
      throw new Error("kaput");
    },
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, false);
  assert.match(health.problems[0], /^acme-site \(111111111\): report failed \(network error\)$/);
  assert.equal(health.details["acme-site.errorStatus"], null);
});

test("source_health marks the credential expired on invalid_grant and skips property checks", async () => {
  const env = createEnv({
    token: async () => jsonResponse(400, { error: "invalid_grant", error_description: `Invalid JWT ${TEST_KEYS.privateKey}` }),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "expired");
  assert.equal(health.details.tokenOk, false);
  assert.equal(env.apiCalls.length, 0);
  assert.equal(health.problems.length, 1);
  assert.match(health.problems[0], /^token exchange failed \(HTTP 400, invalid_grant\)$/);
  assert.ok(!JSON.stringify(health).includes("PRIVATE KEY"));
});

test("source_health marks other token failures as unknown", async () => {
  const env = createEnv({ token: async () => jsonResponse(401, { error: "invalid_client" }) });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.credential.state, "unknown");
  assert.equal(health.ok, false);
});

test("source_health downgrades the credential to unknown when the API keeps answering 401", async () => {
  const env = createEnv({ api: async () => jsonResponse(401, { error: { message: "nope" } }) });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
});

test("the lag is two days", () => {
  assert.equal(LAG_DAYS, 2);
});

test("a month closed two days ago is complete and one closed yesterday is partial (UTC)", async () => {
  const make = (start) =>
    createEnv({ properties: [{ id: "111111111", project: "acme-site" }], start, api: async (call) => monthlyApi(call) });
  const onLastDay = make("2026-11-02T08:00:00Z");
  const early = await collectSourceSnapshot(onLastDay.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(pick(early, "activeUsers", "acme-site").points[0].completeness, "partial");
  const settled = make("2026-11-03T00:00:00Z");
  const late = await collectSourceSnapshot(settled.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(pick(late, "activeUsers", "acme-site").points[0].completeness, "complete");
});

test("the property time zone decides today, so a zone behind UTC keeps the month partial longer", async () => {
  const instant = "2026-11-03T01:00:00Z";
  const utc = createEnv({ properties: [{ id: "111111111", project: "acme-site" }], start: instant, api: async (call) => monthlyApi(call) });
  const behind = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    start: instant,
    timezone: "America/Sao_Paulo",
    api: async (call) => monthlyApi(call),
  });
  const inUtc = await collectSourceSnapshot(utc.ctx, { from: "2026-10-01", to: "2026-10-31" });
  const inBehind = await collectSourceSnapshot(behind.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(pick(inUtc, "activeUsers", "acme-site").points[0].completeness, "complete");
  assert.equal(pick(inBehind, "activeUsers", "acme-site").points[0].completeness, "partial");
  assert.equal(inBehind.generatedAt, "2026-11-03T01:00:00.000Z");
});

test("a zone ahead of UTC settles the month earlier", async () => {
  const instant = "2026-11-02T20:00:00Z";
  const utc = createEnv({ properties: [{ id: "111111111", project: "acme-site" }], start: instant, api: async (call) => monthlyApi(call) });
  const ahead = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    start: instant,
    timezone: "Pacific/Auckland",
    api: async (call) => monthlyApi(call),
  });
  const inUtc = await collectSourceSnapshot(utc.ctx, { from: "2026-10-01", to: "2026-10-31" });
  const inAhead = await collectSourceSnapshot(ahead.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(pick(inUtc, "activeUsers", "acme-site").points[0].completeness, "partial");
  assert.equal(pick(inAhead, "activeUsers", "acme-site").points[0].completeness, "complete");
});

test("the current month boundary follows the property zone at month rollover", async () => {
  const instant = "2026-12-01T02:00:00Z";
  const behind = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    start: instant,
    timezone: "America/Sao_Paulo",
    api: async (call) => monthlyApi(call),
  });
  const snapshot = await collectSourceSnapshot(behind.ctx, { from: "2026-11-01", to: "2026-11-30" });
  assert.equal(pick(snapshot, "activeUsers", "acme-site").points[0].completeness, "partial");
});

test("source_health anchors the report window on today in the property zone", async () => {
  const behind = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    start: "2026-11-18T01:00:00Z",
    timezone: "America/Sao_Paulo",
    api: async () => reportRows([[["20261116"], [3]]]),
  });
  const health = await collectSourceHealth(behind.ctx);
  assert.equal(health.checkedAt, "2026-11-18T01:00:00.000Z");
  assert.deepEqual(behind.apiCalls[0].body.dateRanges, [{ startDate: "2026-11-10", endDate: "2026-11-17" }]);

  const ahead = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    start: "2026-11-18T23:30:00Z",
    timezone: "Pacific/Auckland",
    api: async () => reportRows([[["20261116"], [3]]]),
  });
  await collectSourceHealth(ahead.ctx);
  assert.deepEqual(ahead.apiCalls[0].body.dateRanges, [{ startDate: "2026-11-12", endDate: "2026-11-19" }]);
});
