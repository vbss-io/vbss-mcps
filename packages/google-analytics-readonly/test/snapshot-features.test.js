import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceSnapshot, snapshotSettings, MAX_SNAPSHOT_DAYS, ATTRIBUTION_LAG_DAYS } from "../src/source.js";
import { createEnv, jsonResponse, reportRows } from "./helpers.js";

const ONE = [{ id: "111111111", project: "acme-site" }];
const RANGE = { from: "2026-09-01", to: "2026-11-18" };
const BASE_ROWS = [
  [["202609"], [100, 200, 50, 5, 150, 400, 0.5, 90]],
  [["202610"], [110, 210, 55, 6, 160, 420, 0.6, 95]],
  [["202611"], [30, 60, 10, 1, 40, 100, 0.4, 80]],
];

function route({ base = () => reportRows(BASE_ROWS), admin, byDimension = {}, quota } = {}) {
  return async (call) => {
    if (call.url.includes("analyticsadmin.googleapis.com")) {
      return admin ? admin(call) : { keyEvents: [] };
    }
    const names = call.body.dimensions.map((dimension) => dimension.name);
    const handler = names.length === 1 ? base : byDimension[names[1]];
    assert.ok(handler, `unexpected report for dimensions ${names.join(",")}`);
    const data = await handler(call, names);
    if (data instanceof Response) return data;
    return quota ? { propertyQuota: { tokensPerDay: quota }, ...data } : data;
  };
}

function find(snapshot, metric, dimensions) {
  return snapshot.series.find(
    (series) => series.metric === metric && JSON.stringify(series.dimensions) === JSON.stringify(dimensions)
  );
}

function values(series) {
  return series.points.map((point) => point.value);
}

function completeness(series) {
  return series.points.map((point) => point.completeness);
}

test("snapshotSettings defaults are backward compatible and merge the channels boolean", () => {
  assert.deepEqual(snapshotSettings({}), { granularity: "month", dimensions: [], keyEventsTop: 10, funnels: {} });
  assert.deepEqual(snapshotSettings({ snapshotChannels: true, snapshotDimensions: ["device"] }).dimensions, ["channel", "device"]);
  assert.deepEqual(snapshotSettings({ snapshotChannels: true, snapshotDimensions: ["channel"] }).dimensions, ["channel"]);
});

test("daily granularity requests the date dimension and emits one point per day with lag-aware completeness", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { snapshotGranularity: "day" },
    api: route({
      base: () =>
        reportRows([
          [["20261114"], [1, 2, 3, 4, 5, 6, 0.5, 10]],
          [["20261116"], [5, 6, 7, 8, 9, 10, 0.7, 20]],
          [["20261118"], [9, 9, 9, 9, 9, 9, 0.9, 30]],
        ]),
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-11-14", to: "2026-11-18" });
  assert.equal(env.apiCalls.length, 1);
  assert.deepEqual(env.apiCalls[0].body.dimensions, [{ name: "date" }]);
  const sessions = find(snapshot, "sessions", { project: "acme-site" });
  assert.deepEqual(sessions.points.map((point) => [point.from, point.to]), [
    ["2026-11-14", "2026-11-14"],
    ["2026-11-15", "2026-11-15"],
    ["2026-11-16", "2026-11-16"],
    ["2026-11-17", "2026-11-17"],
    ["2026-11-18", "2026-11-18"],
  ]);
  assert.deepEqual(values(sessions), [2, null, 6, null, 9]);
  assert.deepEqual(completeness(sessions), ["complete", "unknown", "partial", "unknown", "partial"]);
  assert.deepEqual(snapshot.period, { from: "2026-11-14T00:00:00.000Z", to: "2026-11-18T23:59:59.000Z" });
});

test("daily granularity is limited to 62 days and monthly keeps its own limit", async () => {
  const env = createEnv({ properties: ONE, extraConfig: { snapshotGranularity: "day" } });
  await assert.rejects(
    collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-11-02" }),
    new RegExp(`spans 63 days, the maximum is ${MAX_SNAPSHOT_DAYS}`)
  );
  assert.equal(env.apiCalls.length, 0);
  const ok = createEnv({ properties: ONE, extraConfig: { snapshotGranularity: "day" }, api: route() });
  await collectSourceSnapshot(ok.ctx, { from: "2026-09-01", to: "2026-11-01" });
  assert.equal(ok.apiCalls.length, 1);
});

test("first user channel, device and new vs returning breakdowns add series with their own dimension names", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { snapshotDimensions: ["first_user_channel", "device", "new_vs_returning"] },
    api: route({
      byDimension: {
        firstUserDefaultChannelGroup: (call) => {
          assert.deepEqual(call.body.metrics, [{ name: "newUsers" }]);
          return reportRows([[["202610", "Organic Search"], [40]], [["202611", ""], [3]]]);
        },
        deviceCategory: () => reportRows([[["202610", "mobile"], [150]], [["202610", "desktop"], [60]]]),
        newVsReturning: (call) => {
          assert.deepEqual(call.body.metrics, [{ name: "activeUsers" }, { name: "sessions" }]);
          return reportRows([
            [["202610", "new"], [55, 70]],
            [["202610", "returning"], [30, 140]],
          ]);
        },
      },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.equal(env.apiCalls.length, 4);
  const first = find(snapshot, "newUsers", { project: "acme-site", first_user_channel: "Organic Search" });
  assert.deepEqual(values(first), [null, 40, null]);
  assert.equal(first.unit, "users");
  assert.deepEqual(values(find(snapshot, "newUsers", { project: "acme-site", first_user_channel: "(not set)" })), [null, null, 3]);
  assert.deepEqual(values(find(snapshot, "sessions", { project: "acme-site", device: "mobile" })), [null, 150, null]);
  assert.deepEqual(values(find(snapshot, "sessions", { project: "acme-site", device: "desktop" })), [null, 60, null]);
  assert.deepEqual(values(find(snapshot, "activeUsers", { project: "acme-site", audience: "new" })), [null, 55, null]);
  assert.deepEqual(values(find(snapshot, "sessions", { project: "acme-site", audience: "returning" })), [null, 140, null]);
  assert.equal(find(snapshot, "newUsers", { project: "acme-site", device: "mobile" }), undefined);
});

test("source medium keeps the top 10 by sessions and folds the rest, plus a native (other) row, into (other)", async () => {
  const rows = Array.from({ length: 12 }, (_, index) => [["202610", `src${String(index).padStart(2, "0")} / organic`], [200 - index * 10]]);
  rows.push([["202611", "src11 / organic"], [4]]);
  rows.push([["202610", "(other)"], [3]]);
  const env = createEnv({
    properties: ONE,
    extraConfig: { snapshotDimensions: ["source_medium"] },
    api: route({ byDimension: { sessionSourceMedium: () => reportRows(rows) } }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  const sourceSeries = snapshot.series.filter((series) => series.dimensions.source_medium && series.metric === "sessions");
  assert.equal(sourceSeries.length, 11);
  assert.ok(find(snapshot, "sessions", { project: "acme-site", source_medium: "src09 / organic" }));
  assert.equal(find(snapshot, "sessions", { project: "acme-site", source_medium: "src10 / organic" }), undefined);
  assert.deepEqual(values(find(snapshot, "sessions", { project: "acme-site", source_medium: "(other)" })), [null, 100 + 90 + 3, 4]);
  assert.equal(find(snapshot, "sessions", { project: "acme-site", source_medium: "src00 / organic" }).points[1].value, 200);
});

test("a breakdown with fewer values than the cap adds no (other) series", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { snapshotDimensions: ["country"] },
    api: route({ byDimension: { country: () => reportRows([[["202610", "Brazil"], [10]], [["202610", "Portugal"], [4]]]) } }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.equal(find(snapshot, "sessions", { project: "acme-site", country: "(other)" }), undefined);
  assert.deepEqual(values(find(snapshot, "sessions", { project: "acme-site", country: "Brazil" })), [null, 10, null]);
});

test("landing pages lose the query string, collapse id-like segments, are cut at two segments and merge before the top 10", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { snapshotDimensions: ["landing_page"] },
    api: route({
      byDimension: {
        landingPage: () =>
          reportRows([
            [["202610", "/blog/post-1?email=jane@example.com&utm=x"], [10]],
            [["202610", "/blog/post-1"], [5]],
            [["202610", "/users/123456/orders"], [7]],
            [["202610", "/u/9f8b7c6d-1234-4abc-8def-0123456789ab"], [2]],
            [["202610", "/a/b/c/d"], [1]],
            [["202610", "/t/abcdefghijklmnopqrstuvwxyz"], [1]],
            [["202610", "/jane@example.com"], [1]],
            [["202610", "/%75ser%40mail.com/x"], [1]],
            [["202610", ""], [3]],
            [["202610", "/"], [6]],
            [["202610", "/p/a%ZZ"], [1]],
          ]),
      },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  const labels = snapshot.series.filter((series) => series.metric === "sessions" && series.dimensions.landing_page).map((series) => series.dimensions.landing_page);
  assert.deepEqual(labels.sort(), ["/", "/:id", "/a/b", "/blog/post-1", "/t/abcdefghijklmnopqrstuvwxyz", "/u/:id", "/users/:id", "(not set)", "/:id/x"].sort());
  assert.equal(find(snapshot, "sessions", { project: "acme-site", landing_page: "/blog/post-1" }).points[1].value, 15);
  assert.equal(find(snapshot, "sessions", { project: "acme-site", landing_page: "/:id" }).points[1].value, 2);
  const text = JSON.stringify(snapshot);
  assert.ok(!text.includes("example.com") && !text.includes("123456") && !text.includes("utm"));
});

test("channel keyEvents stay partial for the 12 day attribution window while the other channel metrics settle after 2 days", async () => {
  assert.equal(ATTRIBUTION_LAG_DAYS, 12);
  const env = createEnv({
    properties: ONE,
    start: "2026-11-08T12:00:00Z",
    snapshotChannels: true,
    api: route({
      base: () => reportRows([[["202610"], [110, 210, 55, 6, 160, 420, 0.6, 95]]]),
      byDimension: { sessionDefaultChannelGroup: () => reportRows([[["202610", "Direct"], [40, 90, 25, 2, 30, 100, 0.5, 60]]]) },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.deepEqual(completeness(find(snapshot, "keyEvents", { project: "acme-site", channel: "Direct" })), ["partial"]);
  assert.deepEqual(completeness(find(snapshot, "sessions", { project: "acme-site", channel: "Direct" })), ["complete"]);
  assert.deepEqual(completeness(find(snapshot, "keyEvents", { project: "acme-site" })), ["complete"]);
  const settled = createEnv({
    properties: ONE,
    start: "2026-11-13T12:00:00Z",
    snapshotChannels: true,
    api: route({
      base: () => reportRows([[["202610"], [1, 2, 3, 4, 5, 6, 0.6, 95]]]),
      byDimension: { sessionDefaultChannelGroup: () => reportRows([[["202610", "Direct"], [1, 2, 3, 4, 5, 6, 0.5, 60]]]) },
    }),
  });
  const later = await collectSourceSnapshot(settled.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.deepEqual(completeness(find(later, "keyEvents", { project: "acme-site", channel: "Direct" })), ["complete"]);
});

test("a failing non channel breakdown is reported as an error class without copying the API message", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { snapshotDimensions: ["device", "country"] },
    api: route({
      byDimension: {
        deviceCategory: () => jsonResponse(500, { error: { message: "secret detail about jane@example.com" } }),
        country: () => jsonResponse(403, { error: { status: "PERMISSION_DENIED", message: "customer data here" } }),
      },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.ok(snapshot.notes.includes("acme-site (111111111): devices breakdown failed (google error 500)"));
  assert.ok(snapshot.notes.includes("acme-site (111111111): countries breakdown failed (permission denied (runReport))"));
  assert.ok(!JSON.stringify(snapshot.notes).includes("jane@example.com"));
  assert.equal(snapshot.series.length, 8);
});

test("breakdown API hints are prefixed with the breakdown name", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { snapshotDimensions: ["device"] },
    api: route({ byDimension: { deviceCategory: () => ({ ...reportRows([[["202610", "mobile"], [1]]]), metadata: { subjectToThresholding: true } }) } }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.ok(snapshot.notes.some((note) => /^acme-site \(111111111\) devices: The report is subject to Google Analytics thresholding/.test(note)));
  assert.deepEqual(completeness(find(snapshot, "sessions", { project: "acme-site", device: "mobile" })), ["unknown", "partial", "unknown"]);
});

test("thresholding, sampling and (other) flags downgrade complete points to partial and add notes", async () => {
  for (const [metadata, pattern] of [
    [{ subjectToThresholding: true }, /thresholding/],
    [{ samplingMetadatas: [{}] }, /sampled/],
    [{ dataLossFromOtherRow: true }, /\(other\) row/],
  ]) {
    const env = createEnv({ properties: ONE, api: route({ base: () => ({ ...reportRows(BASE_ROWS), metadata }) }) });
    const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
    assert.ok(snapshot.notes.some((note) => pattern.test(note)));
    assert.deepEqual(completeness(find(snapshot, "sessions", { project: "acme-site" })), ["partial", "partial", "partial"]);
  }
  const clean = createEnv({ properties: ONE, api: route() });
  const snapshot = await collectSourceSnapshot(clean.ctx, RANGE);
  assert.deepEqual(completeness(find(snapshot, "sessions", { project: "acme-site" })), ["complete", "complete", "partial"]);
});

test("a snapshot measures the property quota and reports tokens consumed and remaining in notes", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { snapshotDimensions: ["device"] },
    api: route({
      quota: { consumed: 7, remaining: 199000 },
      byDimension: { deviceCategory: () => reportRows([[["202610", "mobile"], [1]]]) },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.ok(snapshot.notes.includes("acme-site (111111111): quota consumed 14 tokens across 2 requests, 199000 tokens per day remaining"));
  assert.equal(env.apiCalls[0].body.returnPropertyQuota, true);

  const noRemaining = createEnv({ properties: ONE, api: route({ quota: { consumed: 3 } }) });
  const plain = await collectSourceSnapshot(noRemaining.ctx, RANGE);
  assert.ok(plain.notes.includes("acme-site (111111111): quota consumed 3 tokens across 1 requests"));

  const none = createEnv({ properties: ONE, api: route() });
  assert.ok(!(await collectSourceSnapshot(none.ctx, RANGE)).notes.some((note) => /quota/.test(note)));
});

const REGISTERED = {
  keyEvents: [
    { eventName: "sign_up", createTime: "2026-01-01T00:00:00.000Z", countingMethod: "ONCE_PER_EVENT", custom: true },
    { eventName: "purchase", createTime: "2026-10-15T00:00:00.000Z" },
    { eventName: "never_fired", createTime: "2026-01-01T00:00:00.000Z" },
    { eventName: "no_create_time" },
  ],
};

function keyEventsApi(overrides = {}) {
  return route({
    admin: () => REGISTERED,
    byDimension: {
      eventName: (call) => {
        assert.deepEqual(call.body.metrics, [{ name: "keyEvents" }]);
        assert.deepEqual(call.body.dimensionFilter, {
          filter: { fieldName: "isKeyEvent", stringFilter: { matchType: "EXACT", value: "true" } },
        });
        return reportRows([
          [["202610", "sign_up"], [7]],
          [["202611", "sign_up"], [2]],
        ]);
      },
    },
    ...overrides,
  });
}

test("key events by name use the zero rule: 0 only for registered events with rows in the period", async () => {
  const env = createEnv({ properties: ONE, extraConfig: { keyEventsTop: 4 }, api: keyEventsApi() });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  const admin = env.apiCalls.find((call) => call.url.includes("analyticsadmin"));
  assert.equal(admin.method, "GET");
  assert.match(admin.url, /^https:\/\/analyticsadmin\.googleapis\.com\/v1beta\/properties\/111111111\/keyEvents\?pageSize=200$/);
  const signUp = find(snapshot, "keyEvents", { project: "acme-site", event: "sign_up" });
  assert.equal(signUp.unit, "events");
  assert.deepEqual(values(signUp), [0, 7, 2]);
  assert.deepEqual(completeness(signUp), ["complete", "complete", "partial"]);
  assert.deepEqual(values(find(snapshot, "keyEvents", { project: "acme-site", event: "purchase" })), [null, null, 0]);
  assert.deepEqual(completeness(find(snapshot, "keyEvents", { project: "acme-site", event: "purchase" })), ["unknown", "unknown", "partial"]);
  assert.deepEqual(values(find(snapshot, "keyEvents", { project: "acme-site", event: "never_fired" })), [0, 0, 0]);
  assert.deepEqual(values(find(snapshot, "keyEvents", { project: "acme-site", event: "no_create_time" })), [null, null, null]);
  assert.deepEqual(values(find(snapshot, "keyEvents", { project: "acme-site" })), [5, 6, 1]);
});

test("a key event row dropped by the name guard turns every gap unknown instead of zero", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { keyEventsTop: 4 },
    api: keyEventsApi({
      byDimension: {
        eventName: () => reportRows([[["202610", "sign_up"], [7]], [["202609", "Bad Name!"], [5]], [["202609", "lead_11987654321"], [1]]]),
      },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.deepEqual(values(find(snapshot, "keyEvents", { project: "acme-site", event: "sign_up" })), [null, 7, null]);
  assert.deepEqual(values(find(snapshot, "keyEvents", { project: "acme-site", event: "never_fired" })), [null, null, null]);
  assert.equal(find(snapshot, "keyEvents", { project: "acme-site", event: "Bad Name!" }), undefined);
  assert.ok(snapshot.notes.includes("acme-site (111111111): 2 event rows skipped (unsupported event name format)"));
  assert.ok(!JSON.stringify(snapshot).includes("11987654321"));
});

test("key events by name keep only the top N events ranked by total, ties by name", async () => {
  const env = createEnv({ properties: ONE, extraConfig: { keyEventsTop: 2 }, api: keyEventsApi() });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  const events = snapshot.series.filter((series) => series.dimensions.event).map((series) => series.dimensions.event);
  assert.deepEqual(events.sort(), ["never_fired", "sign_up"]);
});

test("key events by name never produce zero when the property had no rows in the period or the Admin API is unavailable", async () => {
  const noBaseRows = createEnv({
    properties: ONE,
    extraConfig: { keyEventsTop: 4 },
    api: keyEventsApi({ base: () => reportRows([BASE_ROWS[1], BASE_ROWS[2]]) }),
  });
  const snapshot = await collectSourceSnapshot(noBaseRows.ctx, RANGE);
  assert.deepEqual(values(find(snapshot, "keyEvents", { project: "acme-site", event: "sign_up" })), [null, 7, 2]);

  const denied = createEnv({
    properties: ONE,
    extraConfig: { keyEventsTop: 4 },
    api: keyEventsApi({ admin: () => jsonResponse(403, { error: { status: "PERMISSION_DENIED", message: "Admin API has not been used in project 123" } }) }),
  });
  const withoutAdmin = await collectSourceSnapshot(denied.ctx, RANGE);
  assert.deepEqual(values(find(withoutAdmin, "keyEvents", { project: "acme-site", event: "sign_up" })), [null, 7, 2]);
  assert.equal(find(withoutAdmin, "keyEvents", { project: "acme-site", event: "never_fired" }), undefined);
  assert.ok(withoutAdmin.notes.some((note) => note === "acme-site (111111111): key event registry unavailable via Admin API (permission denied (keyEvents)), events without rows stay unknown"));
  assert.ok(!JSON.stringify(withoutAdmin.notes).includes("project 123"));
});

test("key events by name are skipped when disabled and degrade to a note when the report fails", async () => {
  const off = createEnv({ properties: ONE, extraConfig: { keyEventsTop: 0 }, api: route() });
  await collectSourceSnapshot(off.ctx, RANGE);
  assert.equal(off.apiCalls.length, 1);

  const failing = createEnv({
    properties: ONE,
    extraConfig: { keyEventsTop: 3 },
    api: route({ byDimension: { eventName: () => jsonResponse(400, { error: { message: "bad filter jane@example.com" } }) } }),
  });
  const snapshot = await collectSourceSnapshot(failing.ctx, RANGE);
  assert.equal(snapshot.series.length, 8);
  assert.ok(snapshot.notes.includes("acme-site (111111111): key events by name failed (bad request (runReport))"));
  assert.ok(!JSON.stringify(snapshot.notes).includes("jane@example.com"));
});

test("key events by name work per day and downgrade on thresholding", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { keyEventsTop: 1, snapshotGranularity: "day" },
    api: route({
      base: () => reportRows([[["20261110"], [1, 2, 3, 4, 5, 6, 0.5, 10]], [["20261111"], [1, 2, 3, 4, 5, 6, 0.5, 10]]]),
      admin: () => ({ keyEvents: [{ eventName: "sign_up", createTime: "2026-01-01T00:00:00Z" }] }),
      byDimension: { eventName: () => ({ ...reportRows([[["20261110", "sign_up"], [3]]]), metadata: { subjectToThresholding: true } }) },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-11-10", to: "2026-11-11" });
  const series = find(snapshot, "keyEvents", { project: "acme-site", event: "sign_up" });
  assert.deepEqual(values(series), [3, null]);
  assert.deepEqual(completeness(series), ["partial", "unknown"]);
  assert.ok(snapshot.notes.some((note) => /key events: The report is subject to Google Analytics thresholding/.test(note)));
});

test("the funnel proxy emits one activeUsers series per step and marks steps without rows unknown", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { funnelEvents: { "*": ["view", "sign_up", "purchase"] } },
    api: route({
      byDimension: {
        eventName: (call) => {
          assert.deepEqual(call.body.metrics, [{ name: "activeUsers" }]);
          assert.deepEqual(call.body.dimensionFilter, {
            filter: { fieldName: "eventName", inListFilter: { values: ["view", "sign_up", "purchase"] } },
          });
          return reportRows([
            [["202610", "view"], [100]],
            [["202611", "view"], [30]],
            [["202610", "sign_up"], [20]],
          ]);
        },
      },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  const step = (name, index) => find(snapshot, "activeUsers", { project: "acme-site", step: name, step_index: String(index) });
  assert.deepEqual(values(step("view", 1)), [null, 100, 30]);
  assert.deepEqual(values(step("sign_up", 2)), [null, 20, 0]);
  assert.deepEqual(values(step("purchase", 3)), [null, null, null]);
  assert.equal(step("view", 1).unit, "users");
  assert.deepEqual(completeness(step("purchase", 3)), ["unknown", "unknown", "unknown"]);
  assert.ok(snapshot.notes.includes("acme-site (111111111): funnel step purchase has no rows, it may not be instrumented"));
  assert.ok(snapshot.notes.some((note) => /^Funnel series are a proxy/.test(note)));
});

test("the funnel config is per property with a wildcard fallback and stays off otherwise", async () => {
  const env = createEnv({
    extraConfig: { funnelEvents: { "globex-app": ["a_step"] } },
    api: route({ byDimension: { eventName: () => reportRows([[["202610", "a_step"], [4]]]) } }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.equal(env.apiCalls.filter((call) => call.body.dimensionFilter).length, 1);
  assert.ok(find(snapshot, "activeUsers", { project: "globex-app", step: "a_step", step_index: "1" }));
  assert.equal(snapshot.series.filter((series) => series.dimensions.project === "acme-site" && series.dimensions.step).length, 0);
});

test("a failing funnel request is a note and does not drop the other series", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { funnelEvents: { "*": ["view"] } },
    api: route({ byDimension: { eventName: () => jsonResponse(429, { error: { message: "quota" } }) } }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.equal(snapshot.series.length, 8);
  assert.ok(snapshot.notes.includes("acme-site (111111111): funnel failed (rate limited)"));
  assert.ok(env.sleeps.length > 0);
});

test("new series keep the snapshot deterministic and sorted by every dimension", async () => {
  const make = () =>
    createEnv({
      properties: ONE,
      extraConfig: { snapshotDimensions: ["device"], keyEventsTop: 2 },
      api: route({
        admin: () => REGISTERED,
        byDimension: {
          deviceCategory: () => reportRows([[["202610", "mobile"], [1]], [["202610", "desktop"], [2]]]),
          eventName: () => reportRows([[["202610", "sign_up"], [7]]]),
        },
      }),
    });
  const first = await collectSourceSnapshot(make().ctx, RANGE);
  const second = await collectSourceSnapshot(make().ctx, RANGE);
  assert.equal(first.revision, second.revision);
  const keys = first.series.map((series) => `${series.metric}:${series.dimensions.device ?? series.dimensions.event ?? ""}`);
  assert.ok(keys.indexOf("sessions:desktop") < keys.indexOf("sessions:mobile"));
});
