import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { addDays } from "../src/util.js";
import {
  assertHealthShape,
  findSeries,
  healthyRoute,
  igFail,
  json,
  makeContext,
  mediaBody,
  mediaInsightsBody,
  mediaItem,
  NOW,
  SEED,
  seedMarker,
  tokenFile,
  totalBody,
  USER_ID,
  validState,
  viewOf,
  withRoute,
  mid,
} from "./helpers.js";

const MEDIA_PATH = `/v27.0/${USER_ID}/media`;
const DAY = 86400000;
const RANGE = { from: "2026-10-15", to: "2026-11-18" };

function posts(count, { start = 1, kind = {} } = {}) {
  const items = [];
  for (let index = 0; index < count; index++) {
    items.push(mediaItem(mid(start + index), `${addDays("2026-11-18", -(start + index))}T10:00:00+0000`, kind));
  }
  return items;
}

function mediaRoute(items) {
  return (call) => (call.path === MEDIA_PATH ? json(mediaBody(items)) : undefined);
}

function postInsightCalls(ctx) {
  return ctx.calls.filter((call) => /^\/v27\.0\/179\d+\/insights$/.test(call.path));
}

test("a daily snapshot over 35 days with 30 posts stays far below 100 calls and gets cheaper once posts are cached", async () => {
  const ctx = makeContext(withRoute(mediaRoute(posts(30))), { files: validState() });
  const cold = await collectSourceSnapshot(ctx, RANGE, NOW);
  const coldCalls = ctx.calls.length;
  assert.equal(postInsightCalls(ctx).length, 30);
  assert.ok(coldCalls < 100, `cold snapshot used ${coldCalls} calls`);
  assert.equal(coldCalls, 1 + 5 + 1 + 30);
  const cache = viewOf(ctx).media;
  assert.equal(Object.keys(cache).length, 24);
  assert.ok(!(mid(1) in cache));
  assert.ok(mid(7) in cache);
  const before = ctx.calls.length;
  const warm = await collectSourceSnapshot(ctx, RANGE, NOW);
  const warmCalls = ctx.calls.length - before;
  assert.ok(warmCalls < 20, `warm snapshot used ${warmCalls} calls`);
  assert.equal(warmCalls, 1 + 5 + 1 + 6);
  assert.equal(warm.revision, cold.revision);
  assert.deepEqual(findSeries(warm, "post_reach").points, findSeries(cold, "post_reach").points);
});

test("cached post insights are refreshed at most weekly", async () => {
  const ctx = makeContext(withRoute(mediaRoute(posts(10, { start: 10 }))), { files: validState() });
  await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(postInsightCalls(ctx).length, 10);
  const mark = ctx.calls.length;
  ctx.clock.now = new Date(NOW.getTime() + 6 * DAY);
  await collectSourceSnapshot(ctx, RANGE, ctx.clock.now);
  assert.equal(ctx.calls.slice(mark).filter((call) => /\/179\d+\/insights$/.test(call.path)).length, 0);
  const second = ctx.calls.length;
  ctx.clock.now = new Date(NOW.getTime() + 8 * DAY);
  await collectSourceSnapshot(ctx, RANGE, ctx.clock.now);
  assert.equal(ctx.calls.slice(second).filter((call) => /\/179\d+\/insights$/.test(call.path)).length, 10);
});

test("posts newer than a week are never served from the cache", async () => {
  const stale = { fetchedAt: new Date(NOW.getTime() - DAY).toISOString(), publishedAt: "2026-11-16T10:00:00.000Z", values: { reach: 1, views: 1, total_interactions: 1 } };
  const ctx = makeContext(withRoute(mediaRoute([mediaItem(mid(1), "2026-11-16T10:00:00+0000")])), { files: validState({ media: { [mid(1)]: stale } }) });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(postInsightCalls(ctx).length, 1);
  assert.equal(findSeries(snapshot, "post_reach").points.at(-1).value, 100);
  assert.equal(viewOf(ctx).media[mid(1)].values.reach, 1);
});

test("only posts published inside the requested window get insight calls", async () => {
  const items = [...posts(3, { start: 1 }), mediaItem(mid(901), "2026-08-01T10:00:00+0000"), mediaItem(mid(902), "2026-07-01T10:00:00+0000")];
  const ctx = makeContext(withRoute(mediaRoute(items)), { files: validState() });
  await collectSourceSnapshot(ctx, RANGE, NOW);
  const ids = postInsightCalls(ctx).map((call) => call.path.split("/")[2]);
  assert.deepEqual(ids.sort(), [mid(1), mid(2), mid(3)]);
  const mediaCall = ctx.calls.find((call) => call.path === MEDIA_PATH);
  assert.equal(Number(mediaCall.query.since), Date.parse("2026-10-15T00:00:00Z") / 1000);
});

test("once the combined call is refused for a media type the per-metric calls are used directly for the next posts of that type", async () => {
  const route = withRoute(mediaRoute(posts(6, { start: 1, kind: { media_type: "CAROUSEL_ALBUM" } })), (call) => {
    if (!/^\/v27\.0\/179\d+\/insights$/.test(call.path)) return undefined;
    const metrics = call.query.metric.split(",");
    if (metrics.length > 1) return igFail(400, "combined metrics refused");
    return json(mediaInsightsBody(metrics, () => 3));
  });
  const ctx = makeContext(route, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  const calls = postInsightCalls(ctx);
  assert.equal(calls.length, 1 + 3 * 6);
  assert.equal(calls.filter((call) => call.query.metric.includes(",")).length, 1);
  assert.equal(findSeries(snapshot, "post_reach").points.at(-1).value, 18);
  assert.equal(viewOf(ctx).flags.filter((name) => name.startsWith("split-")).length, 1);
  const other = makeContext(route, { sharedFiles: ctx.fs.files, sharedDirs: ctx.fs.dirs, clock: ctx.clock });
  ctx.clock.now = new Date(NOW.getTime() + 8 * DAY);
  await collectSourceSnapshot(other, RANGE, ctx.clock.now);
  assert.equal(postInsightCalls(other).filter((call) => call.query.metric.includes(",")).length, 0);
});

test("a media type that does not need the split keeps using the combined call", async () => {
  const route = withRoute(mediaRoute([...posts(2, { start: 1, kind: { media_type: "CAROUSEL_ALBUM" } }), ...posts(2, { start: 3 })]), (call) => {
    if (!/^\/v27\.0\/1790000000[12]\/insights$/.test(call.path)) return undefined;
    const metrics = call.query.metric.split(",");
    return metrics.length > 1 ? igFail(400, "refused") : json(mediaInsightsBody(metrics, () => 1));
  });
  const ctx = makeContext(route, { files: validState() });
  await collectSourceSnapshot(ctx, RANGE, NOW);
  const combined = postInsightCalls(ctx).filter((call) => call.query.metric.includes(","));
  assert.deepEqual(combined.map((call) => call.path.split("/")[2]).sort(), [mid(1), mid(3), mid(4)]);
});

test("health: a seed seen less than 24 hours ago has an unknown expiry and no problem", async () => {
  const ctx = makeContext(healthyRoute);
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.deepEqual(health.credential, { state: "unknown", expiresAt: null });
  assert.equal(health.details["account.ridgeline.token.expiryKnown"], false);
  assert.deepEqual(health.problems, []);
  assert.ok(!ctx.calls.some((call) => call.path === "/refresh_access_token"));
});

test("health: a failed first refresh leaves the credential unknown with a problem and retries at most once per hour", async () => {
  const route = withRoute((call) => (call.path === "/refresh_access_token" ? igFail(500, `down access_token=${SEED}`, { code: 1 }) : undefined));
  const files = { ...tokenFile({ token: SEED, source: "seed", ageMs: 2 * DAY, remainingMs: null }), ...seedMarker() };
  const ctx = makeContext(route, { files });
  const first = await collectSourceHealth(ctx, NOW);
  assertHealthShape(first);
  assert.equal(first.ok, false);
  assert.deepEqual(first.credential, { state: "unknown", expiresAt: null });
  assert.match(first.problems[0], /token refresh failed: instagram error 500/);
  assert.ok(!JSON.stringify(first).includes(SEED));
  const refreshes = () => ctx.calls.filter((call) => call.path === "/refresh_access_token").length;
  assert.equal(refreshes(), 1);
  ctx.clock.now = new Date(NOW.getTime() + 20 * 60 * 1000);
  const second = await collectSourceHealth(ctx, ctx.clock.now);
  assert.equal(refreshes(), 1);
  assert.match(second.problems[0], /token refresh failed/);
  ctx.clock.now = new Date(NOW.getTime() + 61 * 60 * 1000);
  await collectSourceHealth(ctx, ctx.clock.now);
  assert.equal(refreshes(), 2);
});

const DOCUMENTED = withRoute(mediaRoute(posts(30)), (call) => {
  if (call.path !== `/v27.0/${USER_ID}/insights`) return undefined;
  const { metric, metric_type: type } = call.query;
  if (type === "time_series" && metric !== "reach" && metric !== "follower_count") return igFail(400, `metric_type time_series is not supported for ${metric}`);
  if (type === "total_value") return json(totalBody(metric, 5));
  return undefined;
});

test("under the documented API (time series only for reach and follower_count) the first snapshot is a one-off of about 127 calls and the daily ones about 19", async () => {
  const ctx = makeContext(DOCUMENTED, { files: validState() });
  const cold = await collectSourceSnapshot(ctx, RANGE, NOW);
  const coldCalls = ctx.calls.length;
  assert.equal(coldCalls, 1 + 2 + 3 * (1 + 30) + 1 + 30);
  assert.deepEqual(viewOf(ctx).flags.filter((name) => name.startsWith("ts-refused-")).sort(), ["ts-refused-accounts_engaged", "ts-refused-total_interactions", "ts-refused-views"]);
  assert.equal(findSeries(cold, "views").points.filter((point) => point.value === 5).length, 30);
  const mark = ctx.calls.length;
  const warm = await collectSourceSnapshot(ctx, RANGE, NOW);
  const warmCalls = ctx.calls.length - mark;
  assert.equal(warmCalls, 1 + 2 + 3 * 3 + 1 + 6);
  assert.ok(!ctx.calls.slice(mark).some((call) => call.query.metric_type === "time_series" && call.query.metric === "views"));
  assert.equal(warm.revision, cold.revision);
  const nextDay = new Date(NOW.getTime() + DAY);
  ctx.clock.now = nextDay;
  const before = ctx.calls.length;
  await collectSourceSnapshot(ctx, { from: "2026-10-16", to: "2026-11-19" }, nextDay);
  assert.ok(ctx.calls.length - before <= 25, `next day used ${ctx.calls.length - before} calls`);
});

test("a time series refusal is probed again after the flag expires", async () => {
  const ctx = makeContext(DOCUMENTED, { files: validState() });
  await collectSourceSnapshot(ctx, RANGE, NOW);
  ctx.clock.now = new Date(NOW.getTime() + 8 * DAY);
  const before = ctx.calls.length;
  await collectSourceSnapshot(ctx, RANGE, ctx.clock.now);
  const probes = ctx.calls.slice(before).filter((call) => call.query.metric_type === "time_series" && call.query.metric === "views");
  assert.equal(probes.length, 1);
});
