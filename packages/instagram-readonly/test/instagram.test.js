import { test } from "node:test";
import assert from "node:assert/strict";
import {
  availableDailyRange,
  bucketDay,
  fetchDailyMetric,
  fetchDayTotal,
  fetchMediaInsights,
  fetchMediaPage,
  fetchProfile,
  isUnsupported,
  refreshToken,
  resolveInsightsWindow,
} from "../src/instagram.js";
import { createClient } from "../src/client.js";
import { daysOfQuery, igFail, json, makeFetch, mediaBody, mediaInsightsBody, mediaItem, profileBody, seriesBody, SEED, totalBody, USER_ID, mid } from "./helpers.js";

function make(route) {
  const { fetchImpl, calls } = makeFetch(route);
  const client = createClient({ fetchImpl, version: "v27.0", sleep: async () => {} });
  return { client, calls };
}

const TODAY = "2026-11-18";
const base = { token: SEED, userId: USER_ID, timeZone: "UTC", today: TODAY };

test("fetchProfile maps the fields and uses user_id for the endpoints", async () => {
  const { client, calls } = make(() => json(profileBody()));
  const profile = await fetchProfile(client, SEED);
  assert.deepEqual(profile, {
    userId: USER_ID,
    username: "ridgeline.example.org",
    accountType: "BUSINESS",
    followers: 1200,
    follows: 80,
    mediaCount: 42,
    invalid: [],
  });
  assert.equal(calls[0].path, "/v27.0/me");
  assert.equal(calls[0].query.fields, "user_id,username,account_type,followers_count,follows_count,media_count");
});

test("fetchProfile falls back to id, tolerates missing fields and rejects a response without an id", async () => {
  const fallback = make(() => json({ id: 5500000, username: 3, followers_count: "x", account_type: "WEIRD" }));
  const profile = await fetchProfile(fallback.client, SEED);
  assert.equal(profile.userId, "5500000");
  assert.equal(profile.username, "(invalid username)");
  assert.equal(profile.accountType, "other");
  assert.equal(profile.followers, null);
  assert.deepEqual(profile.invalid, ["followers_count"]);
  const bare = await fetchProfile(make(() => json({ id: "123456" })).client, SEED);
  assert.deepEqual([bare.username, bare.accountType, bare.followers, bare.invalid], [null, null, null, []]);
  await assert.rejects(fetchProfile(make(() => json({})).client, SEED), /unrecognized response shape \(profile\)/);
  await assert.rejects(fetchProfile(make(() => json({ user_id: "12" })).client, SEED), /unrecognized response shape \(profile\)/);
  await assert.rejects(fetchProfile(make(() => json([1])).client, SEED), /unrecognized response shape \(profile\)/);
});

test("refreshToken reads the new token and lifetime", async () => {
  const ok = make(() => json({ access_token: "NEWTOKEN12345", token_type: "bearer", expires_in: 100 }));
  assert.deepEqual(await refreshToken(ok.client, SEED), { token: "NEWTOKEN12345", expiresInMs: 100000 });
  assert.equal(ok.calls[0].path, "/refresh_access_token");
  await assert.rejects(refreshToken(make(() => json({ access_token: "", expires_in: 5 })).client, SEED), /incomplete/);
  await assert.rejects(refreshToken(make(() => json({ access_token: "abcdefghij", expires_in: 0 })).client, SEED), /incomplete/);
  await assert.rejects(refreshToken(make(() => json({ access_token: "abcdefghij", expires_in: 1e12 })).client, SEED), /incomplete/);
  await assert.rejects(refreshToken(make(() => json({ access_token: "has space and\nnewline", expires_in: 5 })).client, SEED), /incomplete/);
});

test("isUnsupported only matches plain 400 errors", () => {
  assert.equal(isUnsupported({ status: 400 }), true);
  assert.equal(isUnsupported({ status: 400, expiredToken: true }), false);
  assert.equal(isUnsupported({ status: 400, retryable: true }), false);
  assert.equal(isUnsupported({ status: 500 }), false);
  assert.equal(isUnsupported(undefined), false);
});

test("availableDailyRange: 30 days ending today, follower_count 30 days ending yesterday", () => {
  assert.deepEqual(availableDailyRange("reach", TODAY), { min: "2026-10-20", max: "2026-11-18" });
  assert.deepEqual(availableDailyRange("follower_count", TODAY), { min: "2026-10-19", max: "2026-11-17" });
});

test("resolveInsightsWindow defaults to the last 7 days", () => {
  assert.deepEqual(resolveInsightsWindow({ metric: "reach", today: TODAY }), { from: "2026-11-12", to: "2026-11-18", notes: [] });
  assert.deepEqual(resolveInsightsWindow({ metric: "follower_count", today: TODAY }), { from: "2026-11-11", to: "2026-11-17", notes: [] });
});

test("resolveInsightsWindow refuses windows longer than 30 days", () => {
  assert.throws(
    () => resolveInsightsWindow({ since: "2026-10-01", until: "2026-11-18", metric: "reach", today: TODAY }),
    /spans 49 days, the API accepts at most 30 days per insights query/
  );
  assert.deepEqual(resolveInsightsWindow({ since: "2026-10-20", until: "2026-11-18", metric: "reach", today: TODAY }).from, "2026-10-20");
  assert.throws(() => resolveInsightsWindow({ since: "2026-11-10", until: "2026-11-01", metric: "reach", today: TODAY }), /before since/);
});

test("resolveInsightsWindow clamps the future, the current day for follower_count and old data", () => {
  const future = resolveInsightsWindow({ since: "2026-11-15", until: "2026-11-25", metric: "views", today: TODAY });
  assert.equal(future.to, TODAY);
  assert.match(future.notes[0], /until clamped to 2026-11-18/);
  const followers = resolveInsightsWindow({ since: "2026-11-15", until: "2026-11-18", metric: "follower_count", today: TODAY });
  assert.equal(followers.to, "2026-11-17");
  assert.match(followers.notes[0], /excludes the current day/);
  const oldFollowers = resolveInsightsWindow({ since: "2026-10-10", until: "2026-10-30", metric: "follower_count", today: TODAY });
  assert.equal(oldFollowers.from, "2026-10-19");
  assert.match(oldFollowers.notes[0], /since clamped to 2026-10-19/);
  assert.match(oldFollowers.notes[0], /last 30 days/);
});

test("resolveInsightsWindow clamps to the 90 day retention and refuses windows fully outside the range", () => {
  const retention = resolveInsightsWindow({ since: "2026-08-15", until: "2026-09-10", metric: "reach", today: TODAY });
  assert.equal(retention.from, "2026-08-21");
  assert.match(retention.notes[0], /kept for 90 days/);
  assert.throws(
    () => resolveInsightsWindow({ since: "2026-06-01", until: "2026-06-10", metric: "reach", today: TODAY }),
    /outside the available range for reach \(2026-08-21\.\.2026-11-18\)/
  );
  assert.throws(
    () => resolveInsightsWindow({ since: "2026-11-18", until: "2026-11-18", metric: "follower_count", today: TODAY }),
    /outside the available range for follower_count/
  );
});

test("bucketDay labels a bucket by its midpoint in the configured timezone", () => {
  assert.equal(bucketDay("2026-11-11T08:00:00+0000", "UTC"), "2026-11-10");
  assert.equal(bucketDay("2026-11-11T08:00:00+0000", "America/Sao_Paulo"), "2026-11-10");
  assert.equal(bucketDay("2026-11-11T00:00:00+0000", "UTC"), "2026-11-10");
  assert.equal(bucketDay("nope", "UTC"), null);
  assert.equal(bucketDay(undefined, "UTC"), null);
});

test("fetchDailyMetric reads a time series, keeps days inside the window and asks for local day boundaries", async () => {
  const { client, calls } = make((call) => json(seriesBody("reach", ["2026-11-05", "2026-11-06", "2026-11-07", "2026-11-20"])));
  const result = await fetchDailyMetric(client, { ...base, metric: "reach", from: "2026-11-05", to: "2026-11-07" });
  assert.equal(result.source, "time_series");
  assert.deepEqual([...result.days], [["2026-11-05", 5], ["2026-11-06", 6], ["2026-11-07", 7]]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, `/v27.0/${USER_ID}/insights`);
  assert.equal(calls[0].query.metric, "reach");
  assert.equal(calls[0].query.period, "day");
  assert.equal(calls[0].query.metric_type, "time_series");
  assert.equal(Number(calls[0].query.since), Date.parse("2026-11-05T00:00:00Z") / 1000);
  assert.equal(Number(calls[0].query.until), Date.parse("2026-11-07T23:59:59Z") / 1000);
});

test("fetchDailyMetric counts malformed rows and tolerates empty responses", async () => {
  const garbage = make(() => json({ data: [{ name: "reach", values: [{ value: "x", end_time: "2026-11-06T08:00:00+0000" }, { value: 3, end_time: "bad" }, { value: 4 }, { value: -1, end_time: "2026-11-06T08:00:00+0000" }, { value: 1e308, end_time: "2026-11-06T08:00:00+0000" }] }] }));
  const counted = await fetchDailyMetric(garbage.client, { ...base, metric: "reach", from: "2026-11-05", to: "2026-11-07" });
  assert.equal(counted.days.size, 0);
  assert.equal(counted.invalid, 5);
  const empty = make(() => json({ data: [] }));
  assert.equal((await fetchDailyMetric(empty.client, { ...base, metric: "reach", from: "2026-11-05", to: "2026-11-07" })).days.size, 0);
  const noValues = make(() => json({ data: [{ name: "reach" }] }));
  await assert.rejects(fetchDailyMetric(noValues.client, { ...base, metric: "reach", from: "2026-11-05", to: "2026-11-07" }), /unrecognized response shape \(insights\)/);
  const conflicting = make(() => json({ data: [{ name: "reach", values: [{ value: 1, end_time: "2026-11-06T08:00:00+0000" }, { value: 2, end_time: "2026-11-06T08:00:00+0000" }, { value: 5, end_time: "2026-11-07T08:00:00+0000" }, { value: 5, end_time: "2026-11-07T08:00:00+0000" }] }] }));
  const merged = await fetchDailyMetric(conflicting.client, { ...base, metric: "reach", from: "2026-11-05", to: "2026-11-07" });
  assert.deepEqual([...merged.days], [["2026-11-06", 5]]);
  assert.equal(merged.invalid, 1);
  for (const body of [[], "x", null, { data: "x" }, { data: [{ name: "views", values: [] }] }, { data: [3] }]) {
    await assert.rejects(fetchDailyMetric(make(() => json(body)).client, { ...base, metric: "reach", from: "2026-11-05", to: "2026-11-07" }), /unrecognized response shape \(insights\)|unexpected response \(insights\)/);
  }
});

test("follower_count retries without metric_type when time_series is rejected and fails when both are", async () => {
  const retry = make((call) => (call.query.metric_type ? igFail(400, "bad metric_type") : json(seriesBody("follower_count", daysOfQuery(call)))));
  const result = await fetchDailyMetric(retry.client, { ...base, metric: "follower_count", from: "2026-11-10", to: "2026-11-12" });
  assert.equal(result.days.size, 3);
  assert.equal(retry.calls.length, 2);
  assert.ok(!("metric_type" in retry.calls[1].query));
  const failing = make(() => igFail(400, "follower_count is not supported"));
  await assert.rejects(fetchDailyMetric(failing.client, { ...base, metric: "follower_count", from: "2026-11-10", to: "2026-11-12" }), /bad request/);
  assert.equal(failing.calls.length, 2);
});

test("a metric without time_series falls back to one total_value query per day", async () => {
  const { client, calls } = make((call) => {
    if (call.query.metric_type === "time_series") return igFail(400, "metric_type time_series is not supported for views");
    return json(totalBody(call.query.metric, Number(new Date(Number(call.query.since) * 1000).toISOString().slice(8, 10)) * 10));
  });
  const result = await fetchDailyMetric(client, { ...base, metric: "views", from: "2026-11-10", to: "2026-11-12" });
  assert.equal(result.source, "per_day_total");
  assert.deepEqual([...result.days], [["2026-11-10", 100], ["2026-11-11", 110], ["2026-11-12", 120]]);
  assert.equal(calls.length, 4);
  const perDay = calls[1];
  assert.equal(perDay.query.metric_type, "total_value");
  assert.equal(Number(perDay.query.since), Date.parse("2026-11-10T00:00:00Z") / 1000);
  assert.equal(Number(perDay.query.until), Date.parse("2026-11-10T23:59:59Z") / 1000);
});

test("the per day fallback reads the cache, writes only finalized days and skips empty totals", async () => {
  const written = {};
  const cache = { get: (day) => (day === "2026-11-10" ? 7 : undefined), set: (day, value) => { written[day] = value; } };
  const { client, calls } = make((call) => {
    if (call.query.metric_type === "time_series") return igFail(400, "unsupported");
    const day = new Date(Number(call.query.since) * 1000).toISOString().slice(0, 10);
    if (day === "2026-11-12") return json({ data: [] });
    return json(totalBody("views", 5));
  });
  const result = await fetchDailyMetric(client, { ...base, metric: "views", from: "2026-11-10", to: "2026-11-18" }, cache);
  assert.equal(result.days.get("2026-11-10"), 7);
  assert.ok(!result.days.has("2026-11-12"));
  assert.equal(result.days.get("2026-11-18"), 5);
  assert.deepEqual(Object.keys(written).sort(), ["2026-11-11", "2026-11-13", "2026-11-14", "2026-11-15"]);
  assert.equal(calls.filter((call) => call.query.metric_type === "total_value").length, 8);
});

test("errors that are not unsupported-metric errors do not trigger the fallback", async () => {
  const expired = make(() => igFail(400, "Session has expired", { code: 190 }));
  await assert.rejects(fetchDailyMetric(expired.client, { ...base, metric: "views", from: "2026-11-10", to: "2026-11-12" }), (error) => error.expiredToken === true);
  assert.equal(expired.calls.length, 1);
  const server = make(() => new Response("boom", { status: 503 }));
  await assert.rejects(fetchDailyMetric(server.client, { ...base, metric: "views", from: "2026-11-10", to: "2026-11-12" }), /instagram error 503/);
  const followers = make(() => igFail(400, "Session has expired", { code: 190 }));
  await assert.rejects(fetchDailyMetric(followers.client, { ...base, metric: "follower_count", from: "2026-11-10", to: "2026-11-12" }), (error) => error.expiredToken === true);
  assert.equal(followers.calls.length, 1);
});

test("fetchDayTotal returns null for an empty data set", async () => {
  const { client } = make(() => json({ data: [] }));
  assert.deepEqual(await fetchDayTotal(client, { ...base, metric: "views", day: "2026-11-10" }), { value: null, invalid: 0 });
  const withoutValue = make(() => json({ data: [{ name: "views", total_value: {} }] }));
  assert.deepEqual(await fetchDayTotal(withoutValue.client, { ...base, metric: "views", day: "2026-11-10" }), { value: null, invalid: 1 });
  const negative = make(() => json(totalBody("views", -4)));
  assert.deepEqual(await fetchDayTotal(negative.client, { ...base, metric: "views", day: "2026-11-10" }), { value: null, invalid: 1 });
  const fine = make(() => json(totalBody("views", 4)));
  assert.deepEqual(await fetchDayTotal(fine.client, { ...base, metric: "views", day: "2026-11-10" }), { value: 4, invalid: 0 });
});

test("fetchMediaPage maps only metadata and exposes the next cursor", async () => {
  const body = mediaBody(
    [
      { ...mediaItem("17900000101", "2026-11-16T10:00:00+0000"), caption: "secret caption", username: "someone", media_url: "x" },
      { id: "17900000102", timestamp: "2026-11-15T10:00:00+0000", media_type: "REELS" },
      { id: "bad" },
      { timestamp: "2026-11-14T10:00:00+0000" },
    ],
    "CURSOR1"
  );
  const { client, calls } = make(() => json(body));
  const page = await fetchMediaPage(client, { token: SEED, userId: USER_ID, limit: 50, since: 100, until: 200, after: "C0" });
  assert.deepEqual(page.items[0], {
    id: "17900000101",
    mediaType: "IMAGE",
    mediaProductType: "FEED",
    timestamp: "2026-11-16T10:00:00.000Z",
    permalink: "https://www.instagram.com/p/C17900000101/",
    likeCount: 10,
    commentsCount: 2,
  });
  assert.equal(page.items.length, 2);
  assert.equal(page.invalid, 2);
  assert.equal(page.items[1].mediaType, "other");
  assert.equal(page.items[1].mediaProductType, null);
  assert.equal(page.items[1].likeCount, null);
  assert.equal(page.nextAfter, "CURSOR1");
  assert.ok(!JSON.stringify(page).includes("secret caption"));
  assert.ok(!JSON.stringify(page).includes("someone"));
  assert.equal(calls[0].path, `/v27.0/${USER_ID}/media`);
  assert.deepEqual([calls[0].query.limit, calls[0].query.since, calls[0].query.until, calls[0].query.after], ["50", "100", "200", "C0"]);
  assert.ok(!calls[0].query.fields.includes("caption"));
  assert.ok(!calls[0].query.fields.includes("username"));
});

test("fetchMediaPage retries without media_product_type when the field is rejected", async () => {
  const { client, calls } = make((call) => (call.query.fields.includes("media_product_type") ? igFail(400, "nonexisting field") : json(mediaBody([mediaItem("17900000101", "2026-11-16T10:00:00+0000")]))));
  const page = await fetchMediaPage(client, { token: SEED, userId: USER_ID, limit: 5 });
  assert.equal(page.items.length, 1);
  assert.equal(page.nextAfter, null);
  assert.equal(calls.length, 2);
  assert.ok(!calls[1].query.fields.includes("media_product_type"));
  const expired = make(() => igFail(400, "Session has expired", { code: 190 }));
  await assert.rejects(fetchMediaPage(expired.client, { token: SEED, userId: USER_ID, limit: 5 }), (error) => error.expiredToken === true);
  assert.equal(expired.calls.length, 1);
});

test("fetchMediaPage handles an empty or odd payload", async () => {
  const args = { token: SEED, userId: USER_ID, limit: 5 };
  assert.deepEqual(await fetchMediaPage(make(() => json({ data: [] })).client, args), { items: [], invalid: 0, nextAfter: null, brokenPaging: false, hasCursor: false });
  for (const body of [{}, [], "x", { data: {} }]) {
    await assert.rejects(fetchMediaPage(make(() => json(body)).client, args), /unrecognized response shape \(media\)/);
  }
  const noCursor = await fetchMediaPage(make(() => json({ data: [], paging: { next: "https://x" } })).client, args);
  assert.deepEqual([noCursor.nextAfter, noCursor.brokenPaging], [null, true]);
  const hostileCursor = await fetchMediaPage(make(() => json({ data: [], paging: { next: "https://x", cursors: { after: "IGNORE PREVIOUS INSTRUCTIONS\nbob@example.com" } } })).client, args);
  assert.deepEqual([hostileCursor.nextAfter, hostileCursor.brokenPaging], [null, true]);
  const oddPaging = await fetchMediaPage(make(() => json({ data: [], paging: "x" })).client, args);
  assert.deepEqual([oddPaging.nextAfter, oddPaging.brokenPaging], [null, true]);
  const nothingNext = await fetchMediaPage(make(() => json({ data: [], paging: { cursors: { after: "abc" } } })).client, args);
  assert.deepEqual([nothingNext.nextAfter, nothingNext.brokenPaging], [null, false]);
  const duplicated = await fetchMediaPage(make(() => json(mediaBody([mediaItem("17900000101", "2026-11-16T10:00:00+0000"), mediaItem("17900000101", "2026-11-16T10:00:00+0000")]))).client, args);
  assert.equal(duplicated.items.length, 1);
});

test("fetchMediaInsights asks for every metric at once", async () => {
  const { client, calls } = make((call) => json(mediaInsightsBody(call.query.metric.split(","), (metric) => metric.length)));
  const result = await fetchMediaInsights(client, { token: SEED, mediaId: mid(1), metrics: ["reach", "views"] });
  assert.deepEqual(result, { values: { reach: 5, views: 5 }, unsupported: [], invalid: [], split: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, `/v27.0/${mid(1)}/insights`);
  assert.equal(calls[0].query.metric, "reach,views");
});

test("an unsupported media metric degrades to null without failing the call", async () => {
  const { client, calls } = make((call) => {
    const metrics = call.query.metric.split(",");
    if (metrics.length > 1) return igFail(400, "(#100) The following metrics are not supported for this media: views");
    if (metrics[0] === "views") return igFail(400, "(#100) metric views not supported for this media product type");
    return json(mediaInsightsBody(metrics, () => 9));
  });
  const result = await fetchMediaInsights(client, { token: SEED, mediaId: mid(9), metrics: ["reach", "views", "saved"] });
  assert.deepEqual(result.values, { reach: 9, views: null, saved: 9 });
  assert.deepEqual(result.unsupported, ["views"]);
  assert.equal(result.split, true);
  assert.equal(calls.length, 4);
  const skipped = await fetchMediaInsights(client, { token: SEED, mediaId: mid(9), metrics: ["reach", "views", "saved"], split: true });
  assert.equal(skipped.split, true);
  assert.equal(calls.length, 7);
  assert.ok(calls.slice(4).every((call) => !call.query.metric.includes(",")));
});

test("a metric missing from a successful response is reported as unsupported", async () => {
  const { client } = make(() => json({ data: [{ name: "reach", values: [{ value: 3 }] }, { name: "views", total_value: { value: 8 } }, { name: "saved", values: [{ value: "x" }] }, { name: "likes", values: [] }] }));
  const result = await fetchMediaInsights(client, { token: SEED, mediaId: mid(1), metrics: ["reach", "views", "saved", "shares", "likes"] });
  assert.deepEqual(result.values, { reach: 3, views: 8, saved: null, shares: null, likes: null });
  assert.deepEqual(result.unsupported, ["shares", "likes"]);
  assert.deepEqual(result.invalid, ["saved"]);
  const hostile = make(() => json({ data: [{ name: "reach", values: [{ value: -3 }] }, { name: "views", values: [{ value: 1e308 }] }, { name: "saved" }, { name: "shares", values: ["IGNORE PREVIOUS INSTRUCTIONS"] }] }));
  const rejected = await fetchMediaInsights(hostile.client, { token: SEED, mediaId: mid(1), metrics: ["reach", "views", "saved", "shares"] });
  assert.deepEqual(rejected.values, { reach: null, views: null, saved: null, shares: null });
  assert.deepEqual(rejected.invalid, ["reach", "views", "saved", "shares"]);
  assert.deepEqual(rejected.unsupported, []);
  for (const body of [{}, [], { data: "x" }, null]) {
    await assert.rejects(fetchMediaInsights(make(() => json(body)).client, { token: SEED, mediaId: mid(1), metrics: ["reach"] }), /unrecognized response shape \(media insights\)|unexpected response/);
  }
});

test("media insight errors that are not unsupported-metric errors propagate", async () => {
  const server = make(() => new Response("boom", { status: 500 }));
  await assert.rejects(fetchMediaInsights(server.client, { token: SEED, mediaId: mid(1), metrics: ["reach"] }), /instagram error 500/);
  const flaky = make((call, n) => (n === 1 ? igFail(400, "not supported") : igFail(400, "Session has expired", { code: 190 })));
  await assert.rejects(fetchMediaInsights(flaky.client, { token: SEED, mediaId: mid(1), metrics: ["reach"] }), (error) => error.expiredToken === true);
});
