import { test } from "node:test";
import assert from "node:assert/strict";
import { BREAKDOWN_KEYS, BREAKDOWNS, parseDimensionList, sanitizeLandingPage } from "../src/breakdowns.js";
import { DEFAULT_KEY_EVENTS_TOP, loadConfig, MAX_FUNNEL_STEPS, MAX_KEY_EVENTS_TOP } from "../src/config.js";
import { dayWindows, formatDay } from "../src/dates.js";
import { fetchRealtimeActiveUsers, fetchReportRows, REALTIME_WINDOW_MINUTES } from "../src/ga4.js";
import { collectSourceHealth } from "../src/source.js";
import { classifyError } from "../src/util.js";
import { createEnv, jsonResponse, reportRows } from "./helpers.js";

const BASE_ENV = { GOOGLE_APPLICATION_CREDENTIALS: "/k", GA4_PROPERTIES: "1:acme,2:Globex App" };

function healthApi({ report, realtime, admin } = {}) {
  return async (call) => {
    if (call.url.includes("analyticsadmin")) return admin ? admin(call) : { keyEvents: [] };
    if (call.url.endsWith(":runRealtimeReport")) return realtime ? realtime(call) : reportRows([[[], [12]]]);
    return report ? report(call) : reportRows([[["20261116"], [10]], [["20261117"], [4]]]);
  };
}

test("source_health adds a realtime liveness check, Admin API status, quota and feature flags to details only", async () => {
  const env = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    extraConfig: { snapshotGranularity: "day", snapshotDimensions: ["device", "country"], keyEventsTop: 5, funnelEvents: { "*": ["view", "sign_up"] } },
    api: healthApi({
      report: () => ({ ...reportRows([[["20261117"], [4]]]), propertyQuota: { tokensPerDay: { consumed: 3, remaining: 199997 } } }),
      realtime: () => ({ ...reportRows([[[], [12]]]), propertyQuota: { tokensPerDay: { consumed: 1, remaining: 199996 } } }),
    }),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, true);
  assert.deepEqual(health.problems, []);
  const details = health.details;
  assert.equal(details["acme-site.realtimeOk"], true);
  assert.equal(details["acme-site.realtimeActiveUsers30m"], 12);
  assert.equal(details["acme-site.realtimeQuotaTokensConsumed"], 1);
  assert.equal(details["acme-site.quotaTokensConsumed"], 3);
  assert.equal(details["acme-site.quotaTokensPerDayRemaining"], 199997);
  assert.equal(details["acme-site.adminApi"], "available");
  assert.equal(details["acme-site.adminApiError"], null);
  assert.equal(details["acme-site.funnelEvents"], "view,sign_up");
  assert.equal(details.snapshotGranularity, "day");
  assert.equal(details.snapshotDimensions, "device,country");
  assert.equal(details.keyEventsTop, 5);
  for (const value of Object.values(details)) {
    assert.ok(["string", "number", "boolean"].includes(typeof value) || value === null);
  }
  const realtime = env.apiCalls.find((call) => call.url.endsWith(":runRealtimeReport"));
  assert.equal(realtime.method, "POST");
  assert.deepEqual(realtime.body.metrics, [{ name: "activeUsers" }]);
  assert.deepEqual(realtime.body.minuteRanges, [{ name: "last30", startMinutesAgo: 29, endMinutesAgo: 0 }]);
  assert.equal(realtime.body.returnPropertyQuota, true);
  assert.equal(REALTIME_WINDOW_MINUTES, 30);
});

test("source_health reports no activity as zero active users and defaults features to off", async () => {
  const env = createEnv({ properties: [{ id: "111111111", project: "acme-site" }], api: healthApi({ realtime: () => ({}) }) });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.details["acme-site.realtimeActiveUsers30m"], 0);
  assert.equal(health.details["acme-site.funnelEvents"], "off");
  assert.equal(health.details.snapshotDimensions, "none");
  assert.equal(health.details["acme-site.quotaTokensConsumed"], null);
});

test("a realtime or Admin API failure never fails the health and is reported as an error class", async () => {
  const env = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    api: healthApi({
      realtime: () => jsonResponse(403, { error: { message: "no realtime for jane@example.com" } }),
      admin: () => jsonResponse(403, { error: { status: "PERMISSION_DENIED", message: "SERVICE_DISABLED project 99" } }),
    }),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, true);
  assert.deepEqual(health.problems, []);
  assert.equal(health.details["acme-site.realtimeOk"], false);
  assert.equal(health.details["acme-site.realtimeActiveUsers30m"], null);
  assert.equal(health.details["acme-site.realtimeError"], "permission denied (runRealtimeReport)");
  assert.equal(health.details["acme-site.adminApi"], "unavailable");
  assert.equal(health.details["acme-site.adminApiError"], "permission denied (keyEvents)");
  assert.ok(!JSON.stringify(health).includes("jane@example.com"));
  assert.ok(!JSON.stringify(health).includes("project 99"));
});

test("a property whose report fails skips realtime but still checks the Admin API", async () => {
  const env = createEnv({
    properties: [{ id: "111111111", project: "acme-site" }],
    api: healthApi({ report: () => jsonResponse(403, { error: { status: "PERMISSION_DENIED", message: "no" } }) }),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, false);
  assert.equal(env.apiCalls.some((call) => call.url.endsWith(":runRealtimeReport")), false);
  assert.equal(health.details["acme-site.adminApi"], "available");
  assert.equal(health.details["acme-site.realtimeOk"], undefined);
});

test("fetchRealtimeActiveUsers returns null for an unreadable value and the quota otherwise", async () => {
  const env = createEnv({ api: async () => reportRows([[[], ["n/a"]]]) });
  const result = await fetchRealtimeActiveUsers(env.client, "111111111");
  assert.equal(result.activeUsers, null);
  assert.deepEqual(result.quota, { consumed: null, remaining: null });
  assert.equal(result.windowMinutes, 30);
});

test("fetchReportRows sends the dimension filter, requests the quota and sums it across pages", async () => {
  const filter = { filter: { fieldName: "eventName", inListFilter: { values: ["a"] } } };
  const env = createEnv({
    api: async (call) => ({
      ...reportRows(Array.from({ length: call.body.limit }, (_, index) => [[`p${call.body.offset + index}`], [1]]), { rowCount: 3000 }),
      propertyQuota: { tokensPerDay: { consumed: 2, remaining: call.body.offset === 0 ? 900 : 500 } },
    }),
  });
  const result = await fetchReportRows(env.client, "111111111", {
    from: "2026-11-01",
    to: "2026-11-02",
    metrics: ["sessions"],
    dimensions: ["pagePath"],
    limit: 3000,
    dimensionFilter: filter,
  });
  assert.deepEqual(env.apiCalls[0].body.dimensionFilter, filter);
  assert.equal(env.apiCalls[0].body.returnPropertyQuota, true);
  assert.equal(env.apiCalls.length, 2);
  assert.deepEqual(result.quota, { consumed: 4, remaining: 500 });
  assert.deepEqual(result.flags, { thresholded: false, sampled: false, otherRow: false });
});

test("fetchReportRows surfaces thresholding as a flag and a note", async () => {
  const env = createEnv({ api: async () => ({ ...reportRows([[["a"], [1]]]), metadata: { subjectToThresholding: true } }) });
  const result = await fetchReportRows(env.client, "111111111", { from: "2026-11-01", to: "2026-11-02", metrics: ["sessions"], dimensions: ["country"], limit: 10 });
  assert.equal(result.flags.thresholded, true);
  assert.match(result.notes[0], /thresholding/);
});

test("loadConfig keeps the old defaults and parses the new settings", () => {
  const base = loadConfig(BASE_ENV);
  assert.equal(base.snapshotGranularity, "month");
  assert.deepEqual(base.snapshotDimensions, []);
  assert.equal(base.keyEventsTop, DEFAULT_KEY_EVENTS_TOP);
  assert.deepEqual(base.funnelEvents, {});
  const config = loadConfig({
    ...BASE_ENV,
    GA4_SNAPSHOT_GRANULARITY: " Day ",
    GA4_SNAPSHOT_DIMENSIONS: "sourceMedium, firstUserChannel, channel, landing_page, newVsReturning, device, country",
    GA4_KEY_EVENTS_TOP: "0",
    GA4_FUNNEL_EVENTS: "view,sign_up;globex app=a_view,b_buy",
  });
  assert.equal(config.snapshotGranularity, "day");
  assert.deepEqual(config.snapshotDimensions, BREAKDOWN_KEYS);
  assert.equal(config.keyEventsTop, 0);
  assert.deepEqual(config.funnelEvents, { "*": ["view", "sign_up"], "Globex App": ["a_view", "b_buy"] });
  assert.equal(loadConfig({ ...BASE_ENV, GA4_KEY_EVENTS_TOP: String(MAX_KEY_EVENTS_TOP) }).keyEventsTop, MAX_KEY_EVENTS_TOP);
  assert.equal(loadConfig({ ...BASE_ENV, GA4_SNAPSHOT_CHANNELS: "true" }).snapshotChannels, true);
});

test("loadConfig rejects malformed new settings with clear messages", () => {
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_SNAPSHOT_GRANULARITY: "week" }), /GA4_SNAPSHOT_GRANULARITY must be "day" or "month"/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_SNAPSHOT_DIMENSIONS: "channel,userId" }), /GA4_SNAPSHOT_DIMENSIONS entry "userId" is not supported/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_KEY_EVENTS_TOP: "-1" }), /GA4_KEY_EVENTS_TOP must be an integer/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_KEY_EVENTS_TOP: "ten" }), /GA4_KEY_EVENTS_TOP must be an integer/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_KEY_EVENTS_TOP: String(MAX_KEY_EVENTS_TOP + 1) }), /from 0 to 50/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_FUNNEL_EVENTS: "nope=a" }), /project "nope", which is not declared/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_FUNNEL_EVENTS: "a;b" }), /for all properties more than once/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_FUNNEL_EVENTS: "acme=a;ACME=b" }), /for "acme" more than once/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_FUNNEL_EVENTS: "acme=" }), /has no events/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_FUNNEL_EVENTS: "bad name!" }), /event "bad name!" is not a valid GA4 event name/);
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_FUNNEL_EVENTS: "a,b,a" }), /repeats an event/);
  const tooMany = Array.from({ length: MAX_FUNNEL_STEPS + 1 }, (_, index) => `e${index}`).join(",");
  assert.throws(() => loadConfig({ ...BASE_ENV, GA4_FUNNEL_EVENTS: tooMany }), /at most 10 events/);
});

test("parseDimensionList accepts aliases, dedupes and returns the canonical order", () => {
  assert.deepEqual(parseDimensionList(undefined), []);
  assert.deepEqual(parseDimensionList("device,channels,Device"), ["channel", "device"]);
  assert.deepEqual(parseDimensionList("source,landing,new-vs-returning"), ["source_medium", "landing_page", "new_vs_returning"]);
  assert.equal(BREAKDOWNS.channel.metrics, null);
});

test("sanitizeLandingPage guards against ids, query strings and deep paths", () => {
  assert.equal(sanitizeLandingPage(undefined), "(not set)");
  assert.equal(sanitizeLandingPage("(not set)"), "(not set)");
  assert.equal(sanitizeLandingPage("/pricing?plan=plus#top"), "/pricing");
  assert.equal(sanitizeLandingPage("/guides/zelda/walkthrough/part-1"), "/guides/zelda");
  assert.equal(sanitizeLandingPage("/order/0123456789abcdef0123/items"), "/order/:id");
  assert.equal(sanitizeLandingPage("/s/session;jsessionid=1"), "/s/:id");
  assert.equal(sanitizeLandingPage("/y/2026"), "/y/:id");
  assert.equal(sanitizeLandingPage("/y/202"), "/y/202");
  assert.equal(sanitizeLandingPage("?only=query"), "/");
});

test("dayWindows lists every day inclusive and classifyError maps statuses to classes", () => {
  const windows = dayWindows(new Date("2026-02-27T00:00:00Z"), new Date("2026-03-01T00:00:00Z"));
  assert.deepEqual(windows.map((window) => window.key), ["2026-02-27", "2026-02-28", "2026-03-01"]);
  assert.deepEqual(windows[0], { key: "2026-02-27", from: "2026-02-27", to: "2026-02-27", calendarStart: "2026-02-27", calendarEnd: "2026-02-27" });
  assert.equal(formatDay(new Date("2026-03-01T00:00:00Z")), "2026-03-01");
  assert.equal(classifyError({ status: 418 }, "x"), "google error 418");
  assert.equal(classifyError(undefined, "x"), "network error");
  assert.equal(classifyError({ status: 500 }, "x"), "google error 500");
  assert.equal(classifyError({ status: 400 }, "x"), "bad request (x)");
  assert.equal(classifyError({ status: 429, code: "RESOURCE_EXHAUSTED" }, "x"), "quota exceeded");
  assert.equal(classifyError({ status: 429, code: null }, "x"), "rate limited");
});
