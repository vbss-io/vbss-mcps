import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EVENTS_AGGREGATE_PATH,
  probeWebAnalytics,
  VISITS_AGGREGATE_PATH,
  VISITS_COUNT_PATH,
  webAnalyticsNote,
  windowMonthsFor,
  windowStartDay,
} from "../src/analytics.js";
import { collectSourceSnapshot } from "../src/source.js";
import { assertSnapshotShape, echoed, healthyRoute, json, makeContext, NOW, TEAM, TOKEN, vercelFail } from "./helpers.js";

const RANGE = { from: "2026-10-01", to: "2026-11-18" };
const ONE_PROJECT = [{ key: "web-app", project: "alpha" }];

const MONTH_ROWS = [
  { timestamp: "2026-10-01T00:00:00.000Z", pageviews: 100, visitors: 60 },
  { timestamp: "2026-11-01T00:00:00.000Z", pageviews: 30, visitors: 20 },
];
const DAY_ROWS = [
  { timestamp: "2026-11-17T00:00:00.000Z", pageviews: 10, visitors: 7 },
  { timestamp: "2026-11-18T00:00:00.000Z", pageviews: 4, visitors: 3 },
];
const EVENT_ROWS = [
  { eventName: "signup", count: 5, visitors: 4 },
  { eventName: "Others", count: 2, visitors: 2 },
  { eventName: "user@example.test", count: 1, visitors: 1 },
  { eventName: "checkout started", count: 3, visitors: 3 },
  { eventName: "no_count", visitors: 1 },
  { count: 9 },
];

function waRoute(overrides = {}) {
  return (call) => {
    if (overrides[call.path]) return overrides[call.path](call);
    if (call.path === VISITS_AGGREGATE_PATH) return echoed(call, call.query.by === "month" ? MONTH_ROWS : DAY_ROWS);
    if (call.path === EVENTS_AGGREGATE_PATH) return echoed(call, EVENT_ROWS);
    if (call.path === "/v7/deployments") return json({ deployments: [], pagination: { count: 0, next: null, prev: null } });
    return healthyRoute(call);
  };
}

function context(route, extra = {}) {
  return makeContext(route, { projects: ONE_PROJECT, features: new Set(["web-analytics"]), webAnalyticsWindowMonths: 12, ...extra });
}

function find(snapshot, metric, extra = {}) {
  return snapshot.series.find(
    (item) => item.metric === metric && Object.entries(extra).every(([key, value]) => item.dimensions[key] === value)
  );
}

test("windowMonthsFor prefers the env override, then the plan, then the conservative default", () => {
  assert.deepEqual(windowMonthsFor({ override: 24, plan: "hobby" }), { months: 24, source: "env" });
  assert.deepEqual(windowMonthsFor({ override: null, plan: "pro" }), { months: 12, source: "plan" });
  assert.deepEqual(windowMonthsFor({ override: undefined, plan: "enterprise" }), { months: 24, source: "plan" });
  assert.deepEqual(windowMonthsFor({ override: null, plan: "hobby" }), { months: 1, source: "plan" });
  assert.deepEqual(windowMonthsFor({ override: null, plan: null }), { months: 1, source: "default" });
  assert.deepEqual(windowMonthsFor({ override: null, plan: "mystery" }), { months: 1, source: "default" });
  assert.equal(windowStartDay("2026-11-18", 12), "2025-11-18");
  assert.match(webAnalyticsNote("2025-11-18", { months: 12, source: "plan" }), /12 month\(s\) \(plan\).*before 2025-11-18 are unknown/);
});

test("snapshot builds monthly and daily page views and visitors and the top custom event names", async () => {
  const ctx = context(waRoute());
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  assert.deepEqual(find(snapshot, "page_views").dimensions, { project: "alpha", vercelProject: "web-app" });
  assert.equal(find(snapshot, "page_views").unit, "pageviews");
  assert.equal(find(snapshot, "visitors").unit, "visitors");
  assert.deepEqual(find(snapshot, "page_views").points, [
    { from: "2026-10-01", to: "2026-10-31", value: 100, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 30, completeness: "partial" },
  ]);
  assert.deepEqual(find(snapshot, "visitors").points.map((point) => point.value), [60, 20]);
  const daily = find(snapshot, "page_views_daily").points;
  assert.equal(daily.length, 49);
  assert.deepEqual(daily.find((point) => point.from === "2026-10-05"), { from: "2026-10-05", to: "2026-10-05", value: 0, completeness: "complete" });
  assert.deepEqual(daily.find((point) => point.from === "2026-11-17"), { from: "2026-11-17", to: "2026-11-17", value: 10, completeness: "complete" });
  assert.deepEqual(daily.find((point) => point.from === "2026-11-18"), { from: "2026-11-18", to: "2026-11-18", value: 4, completeness: "partial" });
  assert.equal(find(snapshot, "visitors_daily").points.find((point) => point.from === "2026-11-17").value, 7);
  const events = snapshot.series.filter((item) => item.metric === "custom_events");
  assert.deepEqual(events.map((item) => item.dimensions.eventName), ["checkout started", "signup"]);
  assert.equal(find(snapshot, "custom_events", { eventName: "signup" }).unit, "events");
  assert.deepEqual(find(snapshot, "custom_events", { eventName: "signup" }).points.map((point) => [point.value, point.completeness]), [
    [5, "complete"],
    [5, "partial"],
  ]);
  assert.ok(snapshot.notes.some((note) => /web analytics: production data, UTC days, reporting window 12 month\(s\) \(env\)/.test(note)));
  assert.ok(!JSON.stringify(snapshot).includes("example.test"));
  assert.ok(ctx.calls.every((call) => call.method === "GET"));
});

test("analytics queries send the project id, the dimension, an exclusive-safe until and the event limit", async () => {
  const ctx = context(waRoute());
  await collectSourceSnapshot(ctx, RANGE, NOW);
  const visits = ctx.calls.filter((call) => call.path === VISITS_AGGREGATE_PATH);
  assert.deepEqual(visits.map((call) => call.query.by).sort(), ["day", "month"]);
  for (const call of visits) {
    assert.equal(call.query.projectId, "prj_web-app");
    assert.equal(call.query.since, "2026-10-01");
    assert.equal(call.query.until, "2026-11-19");
    assert.equal(call.query.limit, "100");
  }
  const events = ctx.calls.filter((call) => call.path === EVENTS_AGGREGATE_PATH);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((call) => [call.query.since, call.query.until]), [["2026-10-01", "2026-11-01"], ["2026-11-01", "2026-11-19"]]);
  assert.ok(events.every((call) => call.query.by === "eventName" && call.query.limit === "20"));
});

test("long ranges query the daily series in chunks of 90 days", async () => {
  const ctx = context(waRoute({ [VISITS_AGGREGATE_PATH]: (call) => echoed(call, []) }));
  await collectSourceSnapshot(ctx, { from: "2025-11-20", to: "2026-11-18" }, NOW);
  const daily = ctx.calls.filter((call) => call.path === VISITS_AGGREGATE_PATH && call.query.by === "day");
  assert.equal(daily.length, 5);
  assert.equal(daily[0].query.since, "2025-11-20");
});

test("days and months before the plan reporting window are unknown, never zero", async () => {
  const ctx = context(waRoute(), { webAnalyticsWindowMonths: 1 });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  const daily = find(snapshot, "page_views_daily").points;
  assert.deepEqual(daily.find((point) => point.from === "2026-10-17"), { from: "2026-10-17", to: "2026-10-17", value: null, completeness: "unknown" });
  assert.equal(daily.find((point) => point.from === "2026-10-18").completeness, "complete");
  assert.equal(find(snapshot, "page_views").points[0].completeness, "partial");
  const visits = ctx.calls.filter((call) => call.path === VISITS_AGGREGATE_PATH);
  assert.ok(visits.every((call) => call.query.since === "2026-10-18"));
  assert.ok(snapshot.notes.some((note) => /days before 2026-10-18 are unknown/.test(note)));
});

test("a range entirely outside the window or in the future makes no analytics call and stays unknown", async () => {
  const ctx = context(waRoute(), { webAnalyticsWindowMonths: 1 });
  const old = await collectSourceSnapshot(ctx, { from: "2026-01-01", to: "2026-02-15" }, NOW);
  assert.equal(ctx.calls.filter((call) => call.path.startsWith("/v1/query")).length, 0);
  assert.ok(find(old, "page_views").points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.ok(find(old, "page_views_daily").points.every((point) => point.value === null));
  assert.equal(snapshotEvents(old), 0);
  const future = await collectSourceSnapshot(ctx, { from: "2026-11-25", to: "2026-12-05" }, NOW);
  assert.ok(find(future, "visitors").points.every((point) => point.value === null));
  assert.ok(find(future, "visitors_daily").points.every((point) => point.value === null));
});

function snapshotEvents(snapshot) {
  return snapshot.series.filter((item) => item.metric === "custom_events").length;
}

test("the plan of the team decides the reporting window when no override is set", async () => {
  const route = waRoute({
    [`/v2/teams/${TEAM}`]: () => json({ id: TEAM, slug: "demo-team", billing: { plan: "pro" } }),
  });
  const ctx = context(route, { teamId: TEAM, webAnalyticsWindowMonths: null });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.ok(snapshot.notes.some((note) => /12 month\(s\) \(plan\)/.test(note)));
  assert.ok(ctx.calls.filter((call) => call.path.startsWith("/v1/query")).every((call) => call.query.teamId === TEAM));
  const unknownPlan = context(waRoute(), { webAnalyticsWindowMonths: null });
  const conservative = await collectSourceSnapshot(unknownPlan, RANGE, NOW);
  assert.ok(conservative.notes.some((note) => /1 month\(s\) \(default\)/.test(note)));
  const failing = context(() => vercelFail(500, "boom"), { webAnalyticsWindowMonths: null });
  const failed = await collectSourceSnapshot(failing, RANGE, NOW);
  assert.ok(failed.series.every((item) => item.points.every((point) => point.value === null)));
});

test("custom events that the plan does not allow leave the visit series in place and add a class note", async () => {
  const route = waRoute({ [EVENTS_AGGREGATE_PATH]: () => vercelFail(403, `custom events need pro ${TOKEN}`, { code: "forbidden" }) });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assertSnapshotShape(snapshot);
  assert.ok(find(snapshot, "page_views"));
  assert.equal(snapshotEvents(snapshot), 0);
  assert.ok(snapshot.notes.includes("web-app/alpha: custom events unavailable: permission denied (web analytics events)"));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
  assert.ok(!JSON.stringify(snapshot).includes("custom events need pro"));
});

test("unavailable or unrecognized visit data yields unknown analytics series and a class note without API text", async () => {
  for (const [response, expected] of [
    [() => vercelFail(403, "private message prj_secret", { code: "forbidden" }), /web analytics unavailable: permission denied \(web analytics\)/],
    [() => vercelFail(404, "x", { code: "not_found" }), /not found \(web analytics\)/],
    [() => vercelFail(429, "x", { code: "rate_limited" }), /rate limited \(web analytics\)/],
    [() => json({ version: 1, data: { unexpected: true } }), /unrecognized response shape \(web analytics\)/],
  ]) {
    const snapshot = await collectSourceSnapshot(context(waRoute({ [VISITS_AGGREGATE_PATH]: response })), RANGE, NOW);
    assertSnapshotShape(snapshot);
    const views = snapshot.series.filter((item) => item.metric.startsWith("page_views") || item.metric.startsWith("visitors"));
    assert.deepEqual(views.map((item) => item.metric).sort(), ["page_views", "page_views_daily", "visitors", "visitors_daily"]);
    assert.ok(views.every((item) => item.points.length > 0 && item.points.every((point) => point.value === null && point.completeness === "unknown")));
    assert.equal(snapshotEvents(snapshot), 0);
    assert.ok(snapshot.notes.some((note) => expected.test(note)), snapshot.notes.join("|"));
    assert.ok(!JSON.stringify(snapshot).includes("private message"));
    assert.ok(!JSON.stringify(snapshot).includes("prj_secret"));
  }
});

test("a row without a number is unknown for that field only", async () => {
  const route = waRoute({
    [VISITS_AGGREGATE_PATH]: (call) =>
      echoed(call,           call.query.by === "month"
            ? [{ timestamp: "2026-10-01T00:00:00.000Z", pageviews: 5 }]
            : [{ timestamp: "2026-11-17T00:00:00.000Z", visitors: 2 }],),
  });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(find(snapshot, "page_views").points[0].value, 5);
  assert.deepEqual(find(snapshot, "visitors").points[0], { from: "2026-10-01", to: "2026-10-31", value: null, completeness: "unknown" });
  const daily = find(snapshot, "page_views_daily").points.find((point) => point.from === "2026-11-17");
  assert.deepEqual(daily, { from: "2026-11-17", to: "2026-11-17", value: null, completeness: "unknown" });
  assert.equal(find(snapshot, "visitors_daily").points.find((point) => point.from === "2026-11-17").value, 2);
  assert.equal(find(snapshot, "page_views_daily").points.find((point) => point.from === "2026-11-16").value, 0);
});

test("a row without a recognizable date makes its period unknown instead of zero, with a count note", async () => {
  const route = waRoute({
    [VISITS_AGGREGATE_PATH]: (call) =>
      echoed(call,           call.query.by === "month"
            ? [{ timestamp: "2026-10-01T00:00:00.000Z", pageviews: 5, visitors: 4 }, { date: "2026-11", pageviews: 9, visitors: 9 }]
            : [{ timestamp: "2026-11-17T00:00:00.000Z", pageviews: 3, visitors: 2 }, { timestamp: "17/11/2026", pageviews: 1, visitors: 1 }, { pageviews: 1 }],),
  });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assertSnapshotShape(snapshot);
  assert.ok(find(snapshot, "page_views").points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.ok(find(snapshot, "visitors_daily").points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.ok(snapshot.notes.includes("web-app/alpha: 1 monthly web analytics rows without a readable date, every month is unknown"));
  assert.ok(snapshot.notes.includes("web-app/alpha: 2 daily web analytics rows without a readable date, the affected days are unknown"));
});

test("only the chunk that returned an unreadable row has unknown days", async () => {
  const route = waRoute({
    [VISITS_AGGREGATE_PATH]: (call) => {
      if (call.query.by === "month") return echoed(call, []);
      if (call.query.since === "2025-11-20") return echoed(call, [{ timestamp: "2025-11-21T00:00:00Z", pageviews: 1, visitors: 1 }, { nothing: true }]);
      const inside = call.query.since <= "2026-05-01" && "2026-05-01" < call.query.until;
      return echoed(call, inside ? [{ timestamp: "2026-05-01T00:00:00Z", pageviews: 8, visitors: 5 }] : []);
    },
  });
  const snapshot = await collectSourceSnapshot(context(route), { from: "2025-11-20", to: "2026-11-18" }, NOW);
  const daily = find(snapshot, "page_views_daily").points;
  assert.equal(daily.find((point) => point.from === "2025-12-01").value, null);
  assert.equal(daily.find((point) => point.from === "2026-05-01").value, 8);
  assert.equal(daily.find((point) => point.from === "2026-05-02").value, 0);
});

test("when no visit row is readable the feature is unavailable with an unrecognized response shape", async () => {
  const route = waRoute({ [VISITS_AGGREGATE_PATH]: () => json({ data: [{ nothing: 1 }, { stamp: "x" }] }) });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assert.ok(snapshot.notes.includes("web-app/alpha: web analytics unavailable: unrecognized response shape (web analytics)"));
  assert.ok(find(snapshot, "page_views").points.every((point) => point.value === null));
});

test("event rows that hide names make absent events unknown: skipped names, the Others bucket and unreadable rows", async () => {
  const cases = [
    [[{ eventName: "signup", count: 5 }, { eventName: "bob@example.com", count: 2 }], /1 event names skipped \(not valid names\)/],
    [[{ eventName: "signup", count: 5 }, { eventName: "Others", count: 9 }], null],
    [[{ eventName: "signup", count: 5 }, { eventName: "x", count: "n/a" }], /1 event rows were unreadable/],
  ];
  for (const [rows, note] of cases) {
    const route = waRoute({
      [EVENTS_AGGREGATE_PATH]: (call) => echoed(call, call.query.since.startsWith("2026-10") ? rows : [{ eventName: "late", count: 1 }]),
    });
    const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
    const signup = snapshot.series.find((item) => item.metric === "custom_events" && item.dimensions.eventName === "signup");
    const late = snapshot.series.find((item) => item.metric === "custom_events" && item.dimensions.eventName === "late");
    assert.equal(signup.points[0].value, 5);
    assert.deepEqual(signup.points[1], { from: "2026-11-01", to: "2026-11-18", value: 0, completeness: "partial" });
    assert.deepEqual(late.points[0], { from: "2026-10-01", to: "2026-10-31", value: null, completeness: "unknown" });
    if (note !== null) assert.ok(snapshot.notes.some((item) => note.test(item)), snapshot.notes.join("|"));
    assert.ok(!JSON.stringify(snapshot).includes("bob@example.com"));
  }
});

test("when no event row is readable custom events are unavailable and the visit series stay", async () => {
  const route = waRoute({ [EVENTS_AGGREGATE_PATH]: () => json({ data: [{ foo: 1 }, { bar: 2 }] }) });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assert.ok(snapshot.notes.includes("web-app/alpha: custom events unavailable: unrecognized response shape (web analytics events)"));
  assert.equal(find(snapshot, "page_views").points[0].value, 100);
  assert.equal(snapshotEvents(snapshot), 0);
});

test("probeWebAnalytics reports availability and the class of a failure", async () => {
  const ok = makeContext(() => json({ version: 1, data: { pageviews: 3, visitors: 2 } }));
  assert.deepEqual(await probeWebAnalytics(ok.client, "prj_a"), { available: true, reason: null });
  assert.equal(ok.calls[0].path, VISITS_COUNT_PATH);
  assert.equal(ok.calls[0].query.projectId, "prj_a");
  const shape = makeContext(() => json({ data: {} }));
  assert.deepEqual(await probeWebAnalytics(shape.client, "prj_a"), { available: false, reason: "unrecognized response shape (web analytics)" });
  const denied = makeContext(() => vercelFail(403, "no"));
  assert.deepEqual(await probeWebAnalytics(denied.client, "prj_a"), { available: false, reason: "permission denied (web analytics)" });
});

function plain(call, data) {
  return json({ version: 1, data });
}

test("without a range echo every day, month and event absent from the response is unknown, never 0", async () => {
  const route = waRoute({
    [VISITS_AGGREGATE_PATH]: (call) => plain(call, call.query.by === "month" ? MONTH_ROWS : DAY_ROWS),
    [EVENTS_AGGREGATE_PATH]: (call) => plain(call, EVENT_ROWS),
  });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assertSnapshotShape(snapshot);
  assert.deepEqual(find(snapshot, "page_views").points.map((point) => point.value), [100, 30]);
  const daily = find(snapshot, "page_views_daily").points;
  assert.equal(daily.find((point) => point.from === "2026-11-17").value, 10);
  assert.deepEqual(daily.find((point) => point.from === "2026-10-05"), { from: "2026-10-05", to: "2026-10-05", value: null, completeness: "unknown" });
  const signup = snapshot.series.find((item) => item.metric === "custom_events" && item.dimensions.eventName === "signup");
  assert.deepEqual(signup.points.map((point) => point.value), [5, 5]);
  const sparse = waRoute({
    [VISITS_AGGREGATE_PATH]: (call) => plain(call, call.query.by === "month" ? [MONTH_ROWS[0]] : []),
  });
  const second = await collectSourceSnapshot(context(sparse), RANGE, NOW);
  assert.deepEqual(find(second, "page_views").points.map((point) => point.value), [100, null]);
  assert.ok(find(second, "visitors_daily").points.every((point) => point.value === null && point.completeness === "unknown"));
});

test("an echo that does not cover the requested range, or has no usable dates, does not license zeros", async () => {
  const clamped = waRoute({
    [VISITS_AGGREGATE_PATH]: (call) => json({ query: { since: "2026-10-18", until: call.query.until }, data: [] }),
  });
  const first = await collectSourceSnapshot(context(clamped), RANGE, NOW);
  assert.ok(find(first, "page_views_daily").points.every((point) => point.value === null));
  const garbage = waRoute({
    [VISITS_AGGREGATE_PATH]: () => json({ query: { since: "soon", until: 5 }, data: [] }),
  });
  const second = await collectSourceSnapshot(context(garbage), RANGE, NOW);
  assert.ok(find(second, "visitors").points.every((point) => point.value === null));
  const covering = waRoute({
    [VISITS_AGGREGATE_PATH]: (call) => json({ query: { since: "2020-01-01", until: "2030-01-01" }, data: [] }),
  });
  const third = await collectSourceSnapshot(context(covering), RANGE, NOW);
  assert.ok(find(third, "page_views_daily").points.every((point) => point.value === 0));
});

test("a row with a present but invalid number is unreadable: negative, string, non-finite or beyond the safe range", async () => {
  for (const bad of [-5, "5", 1e308, 2 ** 60, {}, true, []]) {
    const route = waRoute({
      [VISITS_AGGREGATE_PATH]: (call) =>
        echoed(
          call,
          call.query.by === "month"
            ? [{ timestamp: "2026-10-01T00:00:00Z", pageviews: bad, visitors: 4 }, { timestamp: "2026-11-01T00:00:00Z", pageviews: 3, visitors: 2 }]
            : [{ timestamp: "2026-11-17T00:00:00Z", pageviews: 3, visitors: bad }, { timestamp: "2026-11-16T00:00:00Z", pageviews: 1, visitors: 1 }]
        ),
    });
    const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
    assertSnapshotShape(snapshot);
    const months = find(snapshot, "visitors").points;
    assert.equal(months[0].value, null);
    assert.equal(months[1].value, 2);
    const days = find(snapshot, "page_views_daily").points;
    assert.equal(days.find((point) => point.from === "2026-11-17").value, null);
    assert.equal(days.find((point) => point.from === "2026-11-16").value, 1);
    assert.ok(snapshot.notes.includes("web-app/alpha: 1 monthly web analytics rows with unreadable or duplicate values, the affected months are unknown"));
    assert.ok(snapshot.notes.includes("web-app/alpha: 1 daily web analytics rows with unreadable or duplicate values, the affected days are unknown"));
  }
});

test("duplicate period rows are unreadable", async () => {
  const route = waRoute({
    [VISITS_AGGREGATE_PATH]: (call) =>
      echoed(
        call,
        call.query.by === "month"
          ? [{ timestamp: "2026-10-01T00:00:00Z", pageviews: 1, visitors: 1 }, { timestamp: "2026-10-01T00:00:00Z", pageviews: 2, visitors: 2 }]
          : []
      ),
  });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assert.equal(find(snapshot, "page_views").points[0].value, null);
});

test("event counts that overflow when summed are unknown", async () => {
  const route = waRoute({
    [EVENTS_AGGREGATE_PATH]: (call) =>
      echoed(call, [{ eventName: "signup", count: Number.MAX_SAFE_INTEGER }, { eventName: "signup", count: 5 }, { eventName: "signup", count: 5 }]),
  });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  const signup = snapshot.series.find((item) => item.metric === "custom_events" && item.dimensions.eventName === "signup");
  assert.ok(signup.points.every((point) => point.value === null && point.completeness === "unknown"));
});

test("the visits schema fails the whole feature on a body without a data array, or on a count probe without pageviews", async () => {
  for (const body of [{}, { data: null }, { data: "x" }, { data: { rows: [] } }, [], "text"]) {
    const route = waRoute({ [VISITS_AGGREGATE_PATH]: () => json(body) });
    const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
    assert.ok(snapshot.notes.includes("web-app/alpha: web analytics unavailable: unrecognized response shape (web analytics)"), JSON.stringify(body));
    assert.ok(find(snapshot, "page_views").points.every((point) => point.value === null));
  }
  for (const data of [{ pageviews: -1 }, { pageviews: "3" }, {}, null]) {
    const probe = makeContext(() => json({ data }));
    assert.equal((await probeWebAnalytics(probe.client, "prj_a")).available, false);
  }
});
