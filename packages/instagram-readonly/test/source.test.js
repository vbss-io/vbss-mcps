import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { addDays } from "../src/util.js";
import {
  assertHealthShape,
  assertSnapshotShape,
  findSeries,
  healthyRoute,
  igFail,
  insightsOnly,
  json,
  makeContext,
  mediaBody,
  mediaInsightsBody,
  mediaItem,
  NOW,
  profileBody,
  SEED,
  SEED_B,
  stateOf,
  STATE_TOKEN,
  TWO_ACCOUNTS,
  USER_ID,
  validState,
  withRoute,
} from "./helpers.js";

const MEDIA_PATH = `/v27.0/${USER_ID}/media`;
const DAY = 86400000;

function mediaRoute(items, next = null) {
  return (call) => (call.path === MEDIA_PATH ? json(mediaBody(items, next)) : undefined);
}

function pointOf(series, day) {
  return series.points.find((point) => point.from === day);
}

test("source_health reports a valid token, the account and the latest media", async () => {
  const ctx = makeContext(healthyRoute, { files: validState() });
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.equal(health.checkedAt, "2026-11-18T12:00:00.000Z");
  assert.equal(health.credential.state, "valid");
  assert.equal(health.credential.expiresAt, new Date(NOW.getTime() + 40 * DAY).toISOString());
  assert.equal(health.latestDataAt, "2026-11-16T10:00:00.000Z");
  assert.equal(health.details["account.ridgeline.username"], "ridgeline.example.org");
  assert.equal(health.details["account.ridgeline.accountType"], "BUSINESS");
  assert.equal(health.details["account.ridgeline.followers"], 1200);
  assert.equal(health.details["account.ridgeline.reachable"], true);
  assert.equal(health.details["account.ridgeline.token.refreshed"], false);
  assert.equal(health.details.accountCount, 1);
  assert.deepEqual(health.problems, []);
  assert.deepEqual(health.coverage, { from: "2026-11-18", to: "2026-11-18" });
  assert.ok(ctx.calls.every((call) => call.method === "GET"));
  assert.ok(!JSON.stringify(health).includes(SEED));
  assert.ok(!JSON.stringify(health).includes(STATE_TOKEN));
});

test("source_health records today's totals once per day and keeps the earlier days", async () => {
  const ctx = makeContext(healthyRoute, { files: validState({ history: { "2026-11-17": { followers: 1100, follows: 80, mediaCount: 41 } } }) });
  await collectSourceHealth(ctx, NOW);
  ctx.clock.now = new Date(NOW.getTime() + 3600 * 1000);
  await collectSourceHealth(ctx, ctx.clock.now);
  const history = stateOf(ctx).accounts.ridgeline.history;
  assert.deepEqual(Object.keys(history).sort(), ["2026-11-17", "2026-11-18"]);
  assert.deepEqual(history["2026-11-18"], { followers: 1200, follows: 80, mediaCount: 42 });
  ctx.clock.now = new Date(NOW.getTime() + 24 * 3600 * 1000);
  const next = await collectSourceHealth(ctx, ctx.clock.now);
  assert.equal(Object.keys(stateOf(ctx).accounts.ridgeline.history).length, 3);
  assert.deepEqual(next.coverage, { from: "2026-11-17", to: "2026-11-19" });
});

test("source_health with an expired token reports the expired state and how to fix it without calling the API", async () => {
  const ctx = makeContext(healthyRoute, { files: validState({ ageDays: 61, remainingDays: -1 }) });
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "expired");
  assert.equal(health.credential.expiresAt, new Date(NOW.getTime() - DAY).toISOString());
  assert.match(health.problems[0], /expired or invalid: generate a new token/);
  assert.match(health.problems[0], /INSTAGRAM_RIDGELINE_TOKEN/);
  assert.equal(health.details["account.ridgeline.reachable"], false);
  assert.equal(health.details["account.ridgeline.credential"], "expired");
  assert.equal(ctx.calls.length, 0);
  assert.equal(health.latestDataAt, null);
});

test("source_health turns an API 190 into an expired credential", async () => {
  const ctx = makeContext(
    withRoute((call) => (call.path === "/v27.0/me" ? igFail(400, `Error validating access token: Session has expired access_token=${STATE_TOKEN}`, { code: 190 }) : undefined)),
    { files: validState() }
  );
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.credential.state, "expired");
  assert.equal(health.credential.expiresAt, NOW.toISOString());
  assert.equal(health.ok, false);
  assert.ok(!JSON.stringify(health).includes(STATE_TOKEN));
});

test("source_health flags a token close to expiry and a failed refresh", async () => {
  const ctx = makeContext(
    withRoute((call) => (call.path === "/refresh_access_token" ? igFail(500, "down", { code: 1 }) : undefined)),
    { files: validState({ ageDays: 55, remainingDays: 5 }) }
  );
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.credential.state, "expiring");
  assert.equal(health.ok, false);
  assert.match(health.problems[0], /token refresh failed: HTTP 500/);
  assert.equal(typeof health.details["account.ridgeline.token.refreshError"], "string");
});

test("source_health refreshes the token on the way and reports it", async () => {
  const ctx = makeContext(healthyRoute, { files: validState({ ageDays: 45, remainingDays: 15 }) });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.details["account.ridgeline.token.refreshed"], true);
  assert.equal(health.credential.state, "valid");
  assert.equal(health.ok, true);
});

test("source_health: one bad account does not hide the other and the worst credential wins", async () => {
  const route = withRoute((call) => (call.query.access_token === "IGAAstate-b-1234567890abcdef" ? new Response("down", { status: 500 }) : undefined));
  const ctx = makeContext(route, {
    accounts: TWO_ACCOUNTS,
    files: { ...validState(), ...validState({ key: "indigo", seed: SEED_B, token: "IGAAstate-b-1234567890abcdef", ageDays: 55, remainingDays: 10 }) },
  });
  const files = JSON.parse(Object.values(validState())[0]);
  const second = JSON.parse(Object.values(validState({ key: "indigo", seed: SEED_B, token: "IGAAstate-b-1234567890abcdef", ageDays: 55, remainingDays: 10 }))[0]);
  ctx.fs.files.set(ctx.config.stateFile, JSON.stringify({ version: 1, accounts: { ...files.accounts, ...second.accounts } }));
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.equal(health.details["account.ridgeline.reachable"], true);
  assert.equal(health.details["account.indigo.reachable"], false);
  assert.equal(health.credential.state, "expiring");
  assert.equal(health.problems.length >= 1, true);
});

test("source_health reports a media failure as a problem but keeps the account reachable", async () => {
  const ctx = makeContext(withRoute((call) => (call.path === MEDIA_PATH ? igFail(400, "media broken") : undefined)), { files: validState() });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.ok, false);
  assert.equal(health.details["account.ridgeline.mediaOk"], false);
  assert.match(health.problems[0], /media query failed/);
  assert.equal(health.latestDataAt, null);
});

test("source_health with no media leaves latestDataAt null", async () => {
  const ctx = makeContext(withRoute(mediaRoute([])), { files: validState() });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.ok, true);
  assert.equal(health.latestDataAt, null);
});

test("source_health surfaces a generic account failure without a token", async () => {
  const ctx = makeContext(withRoute((call) => (call.path === "/v27.0/me" ? new Response("oops", { status: 502 }) : undefined)), { files: validState() });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "valid");
  assert.match(health.details["account.ridgeline.error"], /HTTP 502/);
});

test("a media failure with an expired token inside health marks the credential expired", async () => {
  const ctx = makeContext(withRoute((call) => (call.path === MEDIA_PATH ? igFail(400, "Session has expired", { code: 190 }) : undefined)), { files: validState() });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.credential.state, "expired");
});

test("source_snapshot builds daily, history and monthly series with the project dimension", async () => {
  const ctx = makeContext(healthyRoute, {
    files: validState({ history: { "2026-11-16": { followers: 1180, follows: 80, mediaCount: 41 }, "2026-11-17": { followers: 1190, follows: 80, mediaCount: 42 } } }),
  });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.deepEqual(snapshot.period, { from: "2026-11-01T00:00:00.000Z", to: "2026-11-18T23:59:59.000Z" });
  assert.equal(snapshot.rawRef, null);
  assert.equal(snapshot.generatedAt, NOW.toISOString());
  assert.deepEqual(
    [...new Set(snapshot.series.map((series) => series.metric))].sort(),
    ["accounts_engaged", "followers", "media_count", "new_followers", "post_interactions", "post_reach", "post_views", "posts_published", "reach", "total_interactions", "views"]
  );
  for (const series of snapshot.series) {
    assert.deepEqual(series.dimensions, { project: "proj-retro", account: "ridgeline" });
  }
  const followers = findSeries(snapshot, "followers");
  assert.equal(followers.points.length, 18);
  assert.deepEqual(pointOf(followers, "2026-11-17"), { from: "2026-11-17", to: "2026-11-17", value: 1190, completeness: "complete" });
  assert.deepEqual(pointOf(followers, "2026-11-18"), { from: "2026-11-18", to: "2026-11-18", value: 1200, completeness: "partial" });
  assert.deepEqual(pointOf(followers, "2026-11-10"), { from: "2026-11-10", to: "2026-11-10", value: null, completeness: "unknown" });
  assert.equal(pointOf(findSeries(snapshot, "media_count"), "2026-11-16").value, 41);
  assert.equal(findSeries(snapshot, "followers").unit, "followers");
  const reach = findSeries(snapshot, "reach");
  assert.equal(pointOf(reach, "2026-11-05").value, 5);
  assert.equal(pointOf(reach, "2026-11-05").completeness, "complete");
  assert.equal(pointOf(reach, "2026-11-16").completeness, "partial");
  assert.equal(pointOf(reach, "2026-11-18").completeness, "partial");
  const newFollowers = findSeries(snapshot, "new_followers");
  assert.equal(pointOf(newFollowers, "2026-11-17").value, 17);
  assert.deepEqual(pointOf(newFollowers, "2026-11-18"), { from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" });
  assert.ok(snapshot.notes.some((note) => /new_followers is only available from 2026-10-19 to 2026-11-17/.test(note)));
  assert.ok(snapshot.notes.some((note) => /lifetime-to-date/.test(note)));
  assert.ok(snapshot.notes.some((note) => /daily history recorded by this MCP/.test(note)));
  const published = findSeries(snapshot, "posts_published");
  assert.deepEqual(published.points, [{ from: "2026-11-01", to: "2026-11-18", value: 1, completeness: "partial" }]);
  assert.equal(findSeries(snapshot, "post_reach").points[0].value, 100);
  assert.equal(findSeries(snapshot, "post_views").points[0].completeness, "partial");
  assert.ok(!JSON.stringify(snapshot).includes(STATE_TOKEN));
  assert.ok(ctx.calls.every((call) => call.method === "GET"));
  assert.ok(ctx.calls.every((call) => !/\/(comments|replies|media_publish)/.test(call.path)));
});

test("source_snapshot sorts series and gives a stable revision when nothing changed", async () => {
  const run = async (route = healthyRoute) => {
    const ctx = makeContext(route, { files: validState() });
    return collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  };
  const first = await run();
  const second = await run();
  assert.equal(first.revision, second.revision);
  const keys = first.series.map((series) => `${series.dimensions.project}|${series.dimensions.account}|${series.metric}`);
  assert.deepEqual(keys, [...keys].sort());
  const changed = await run(withRoute((call) => (call.path === "/v27.0/me" ? json(profileBody({ followers_count: 1300 })) : undefined)));
  assert.notEqual(changed.revision, first.revision);
});

test("source_snapshot over a long window marks days outside the API range unknown with one note per metric", async () => {
  const ctx = makeContext(healthyRoute, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const reach = findSeries(snapshot, "reach");
  assert.equal(reach.points.length, 79);
  assert.equal(pointOf(reach, "2026-10-19").completeness, "unknown");
  assert.equal(pointOf(reach, "2026-10-19").value, null);
  assert.equal(pointOf(reach, "2026-10-20").value, 20);
  const reachCall = ctx.calls.find((call) => call.query.metric === "reach");
  assert.equal(Number(reachCall.query.since), Date.parse("2026-10-20T00:00:00Z") / 1000);
  assert.equal(snapshot.notes.filter((note) => /^ridgeline\/proj-retro: reach is only available/.test(note)).length, 1);
  assert.equal(snapshot.notes.filter((note) => /^ridgeline\/proj-retro: views is only available/.test(note)).length, 1);
  assert.equal(findSeries(snapshot, "new_followers").points.filter((point) => point.value !== null).length, 30);
});

test("source_snapshot monthly content: closed months are complete, the open month and recent posts are partial", async () => {
  const items = [
    mediaItem("m1", "2026-11-16T10:00:00+0000"),
    mediaItem("m2", "2026-10-20T10:00:00+0000"),
    mediaItem("m3", "2026-10-02T10:00:00+0000"),
    mediaItem("m4", "2026-09-30T23:30:00+0000"),
  ];
  const ctx = makeContext(withRoute(mediaRoute(items)), { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-11-18" }, NOW);
  assert.deepEqual(findSeries(snapshot, "posts_published").points, [
    { from: "2026-09-01", to: "2026-09-30", value: 1, completeness: "complete" },
    { from: "2026-10-01", to: "2026-10-31", value: 2, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 1, completeness: "partial" },
  ]);
  const reach = findSeries(snapshot, "post_reach").points;
  assert.deepEqual(reach.map((point) => [point.value, point.completeness]), [[100, "complete"], [200, "complete"], [100, "partial"]]);
});

test("source_snapshot: a month of recent posts is partial and a month without posts is zero", async () => {
  const items = [mediaItem("m1", "2026-10-30T10:00:00+0000")];
  const ctx = makeContext(withRoute(mediaRoute(items)), { files: validState(), now: new Date("2026-11-04T12:00:00Z") });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-10-31" }, ctx.clock.now);
  const points = findSeries(snapshot, "post_views").points;
  assert.deepEqual(points.map((point) => [point.value, point.completeness]), [[0, "complete"], [100, "partial"]]);
  assert.deepEqual(findSeries(snapshot, "posts_published").points.map((point) => [point.value, point.completeness]), [[0, "complete"], [1, "complete"]]);
});

test("source_snapshot: unsupported media metrics become unknown for that metric only", async () => {
  const route = withRoute((call) => {
    if (/^\/v27\.0\/m\d+\/insights$/.test(call.path)) {
      const metrics = call.query.metric.split(",");
      if (metrics.includes("views")) {
        if (metrics.length > 1) return igFail(400, "views not supported");
        return igFail(400, "views not supported for this media");
      }
      return json(mediaInsightsBody(metrics, () => 7));
    }
    return undefined;
  });
  const ctx = makeContext(route, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.deepEqual(findSeries(snapshot, "post_views").points[0], { from: "2026-11-01", to: "2026-11-18", value: null, completeness: "unknown" });
  assert.equal(findSeries(snapshot, "post_reach").points[0].value, 7);
  assert.equal(findSeries(snapshot, "post_interactions").points[0].value, 7);
});

test("source_snapshot: a post whose insights fail is counted but left out of the sums with a note", async () => {
  const items = [mediaItem("m1", "2026-10-10T10:00:00+0000"), mediaItem("m2", "2026-10-11T10:00:00+0000")];
  const route = withRoute(mediaRoute(items), (call) => (call.path === "/v27.0/m2/insights" ? new Response("boom", { status: 500 }) : undefined));
  const ctx = makeContext(route, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.equal(findSeries(snapshot, "posts_published").points[0].value, 2);
  assert.deepEqual(findSeries(snapshot, "post_reach").points[0], { from: "2026-10-01", to: "2026-10-31", value: 100, completeness: "partial" });
  assert.ok(snapshot.notes.some((note) => /1 posts without insights/.test(note)));
});

test("source_snapshot: a metric that fails becomes unknown with a redacted note, never zero", async () => {
  const route = withRoute(insightsOnly("reach", () => igFail(400, `reach failed access_token=${STATE_TOKEN}`)));
  const ctx = makeContext(route, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-10", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.ok(findSeries(snapshot, "reach").points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.ok(snapshot.notes.some((note) => /reach query failed/.test(note)));
  assert.ok(!JSON.stringify(snapshot).includes(STATE_TOKEN));
  assert.equal(pointOf(findSeries(snapshot, "views"), "2026-11-10").value, 10);
});

test("source_snapshot: an empty insights response is unknown with a note", async () => {
  const route = withRoute(insightsOnly("accounts_engaged", () => json({ data: [] })));
  const ctx = makeContext(route, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-10", to: "2026-11-18" }, NOW);
  assert.ok(findSeries(snapshot, "accounts_engaged").points.every((point) => point.value === null));
  assert.ok(snapshot.notes.some((note) => /accounts_engaged returned no data/.test(note)));
});

test("source_snapshot falls back to per-day totals and caches finalized days in the state file", async () => {
  const route = withRoute(
    insightsOnly("views", (call) => {
      if (call.query.metric_type === "time_series") return igFail(400, "views has no time series");
      return json({ data: [{ name: "views", total_value: { value: Number(new Date(Number(call.query.since) * 1000).toISOString().slice(8, 10)) * 2 } }] });
    })
  );
  const ctx = makeContext(route, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-10", to: "2026-11-18" }, NOW);
  const views = findSeries(snapshot, "views");
  assert.equal(pointOf(views, "2026-11-10").value, 20);
  assert.equal(pointOf(views, "2026-11-18").value, 36);
  const cache = stateOf(ctx).accounts.ridgeline.insightsCache;
  assert.equal(cache["2026-11-10"].views, 20);
  assert.equal(cache["2026-11-15"].views, 30);
  assert.ok(!cache["2026-11-16"]);
  const before = ctx.calls.filter((call) => call.query.metric_type === "total_value").length;
  assert.equal(before, 9);
  await collectSourceSnapshot(ctx, { from: "2026-11-10", to: "2026-11-18" }, NOW);
  const after = ctx.calls.filter((call) => call.query.metric_type === "total_value").length;
  assert.equal(after - before, 3);
});

test("source_snapshot with an expired token keeps the recorded history and reports everything else as unknown", async () => {
  const ctx = makeContext(healthyRoute, {
    files: validState({ ageDays: 61, remainingDays: -1, history: { "2026-11-17": { followers: 1190, follows: 80, mediaCount: 42 } } }),
  });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-15", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(ctx.calls.length, 0);
  assert.equal(pointOf(findSeries(snapshot, "followers"), "2026-11-17").value, 1190);
  assert.equal(pointOf(findSeries(snapshot, "followers"), "2026-11-18").value, null);
  for (const metric of ["reach", "views", "accounts_engaged", "total_interactions", "new_followers", "posts_published", "post_reach"]) {
    assert.ok(findSeries(snapshot, metric).points.every((point) => point.value === null && point.completeness === "unknown"), metric);
  }
  assert.ok(snapshot.notes.some((note) => /expired or invalid: generate a new token/.test(note)));
});

test("source_snapshot: a token rejected mid-run is marked expired", async () => {
  const ctx = makeContext(withRoute(insightsOnly("views", () => igFail(400, "Session has expired", { code: 190 }))), { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-10", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /expired or invalid/.test(note)));
  assert.equal(stateOf(ctx).accounts.ridgeline.expiresAt, NOW.toISOString());
});

test("source_snapshot: a media listing failure leaves the monthly series unknown", async () => {
  const ctx = makeContext(withRoute((call) => (call.path === MEDIA_PATH ? igFail(400, "media broken") : undefined)), { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(findSeries(snapshot, "posts_published").points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.ok(snapshot.notes.some((note) => /media query failed/.test(note)));
  assert.equal(pointOf(findSeries(snapshot, "reach"), "2026-11-05").value, 5);
});

test("source_snapshot: a media listing token error marks the token expired", async () => {
  const ctx = makeContext(withRoute((call) => (call.path === MEDIA_PATH ? igFail(400, "Session has expired", { code: 190 }) : undefined)), { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /expired or invalid/.test(note)));
});

test("source_snapshot: an insights token error on a post marks the token expired", async () => {
  const ctx = makeContext(withRoute((call) => (call.path === "/v27.0/m1/insights" ? igFail(400, "Session has expired", { code: 190 }) : undefined)), { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /expired or invalid/.test(note)));
});

test("source_snapshot: a range that ends after today only has daily points up to today", async () => {
  const ctx = makeContext(healthyRoute, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-15", to: "2026-11-25" }, NOW);
  assertSnapshotShape(snapshot);
  const followers = findSeries(snapshot, "followers");
  assert.equal(followers.points.length, 4);
  assert.equal(followers.points[3].to, "2026-11-18");
  assert.deepEqual(findSeries(snapshot, "posts_published").points, [{ from: "2026-11-15", to: "2026-11-25", value: 1, completeness: "partial" }]);
});

test("source_snapshot: a future range only has the monthly series", async () => {
  const ctx = makeContext(healthyRoute, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-12-01", to: "2026-12-05" }, NOW);
  assertSnapshotShape(snapshot);
  assert.deepEqual([...new Set(snapshot.series.map((series) => series.metric))].sort(), ["post_interactions", "post_reach", "post_views", "posts_published"]);
  assert.ok(!ctx.calls.some((call) => call.path.endsWith("/insights") && call.path.includes(USER_ID)));
});

test("source_snapshot: a range entirely before the API window skips the daily queries", async () => {
  const ctx = makeContext(healthyRoute, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-06-01", to: "2026-06-30" }, NOW);
  assertSnapshotShape(snapshot);
  assert.ok(!ctx.calls.some((call) => call.path === `/v27.0/${USER_ID}/insights`));
  assert.ok(findSeries(snapshot, "reach").points.every((point) => point.value === null));
  assert.ok(findSeries(snapshot, "post_reach").points[0].value !== undefined);
});

test("source_snapshot truncates the media listing, marking the cut month partial and older months unknown", async () => {
  const page = (index) => {
    const items = [];
    for (let offset = 0; offset < 50; offset++) {
      items.push(mediaItem(`m${index * 50 + offset}`, `${addDays("2026-11-18", -(index * 50 + offset))}T10:00:00+0000`));
    }
    return items;
  };
  const route = withRoute((call) => {
    if (call.path !== MEDIA_PATH) return undefined;
    const index = call.query.after ? Number(call.query.after.slice(1)) : 0;
    return json(mediaBody(page(index), `P${index + 1}`));
  });
  const ctx = makeContext(route, { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2025-12-20", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const published = findSeries(snapshot, "posts_published").points;
  assert.equal(published[0].completeness, "unknown");
  assert.equal(published[0].value, null);
  const january = published.find((point) => point.from === "2026-01-01");
  assert.equal(january.completeness, "partial");
  assert.equal(published.find((point) => point.from === "2026-06-01").completeness, "complete");
  assert.ok(snapshot.notes.some((note) => /media list truncated at 300 posts/.test(note)));
  const mediaCalls = ctx.calls.filter((call) => call.path === MEDIA_PATH);
  assert.equal(mediaCalls.length, 6);
  assert.equal(mediaCalls[0].query.limit, "50");
});

test("source_snapshot uses the configured timezone for today and the history day", async () => {
  const now = new Date("2026-11-19T02:00:00Z");
  const ctx = makeContext(healthyRoute, { files: validState(), timezone: "America/Sao_Paulo", now });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-18" }, now);
  assert.deepEqual(Object.keys(stateOf(ctx).accounts.ridgeline.history), ["2026-11-18"]);
  assert.equal(pointOf(findSeries(snapshot, "followers"), "2026-11-18").completeness, "partial");
});

test("source_snapshot covers every configured account with its own project", async () => {
  const route = withRoute((call) => (call.query.access_token === "IGAAstate-b-1234567890abcdef" && call.path === "/v27.0/me" ? json(profileBody({ followers_count: 5000 })) : undefined));
  const first = JSON.parse(Object.values(validState())[0]);
  const second = JSON.parse(Object.values(validState({ key: "indigo", seed: SEED_B, token: "IGAAstate-b-1234567890abcdef" }))[0]);
  const ctx = makeContext(route, { accounts: TWO_ACCOUNTS });
  ctx.fs.files.set(ctx.config.stateFile, JSON.stringify({ version: 1, accounts: { ...first.accounts, ...second.accounts } }));
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-17", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(pointOf(findSeries(snapshot, "followers", "indigo"), "2026-11-18").value, 5000);
  assert.equal(findSeries(snapshot, "followers", "indigo").dimensions.project, "proj-indigo");
  assert.equal(pointOf(findSeries(snapshot, "followers", "ridgeline"), "2026-11-18").value, 1200);
});

test("source_snapshot validates the range", async () => {
  const ctx = makeContext(healthyRoute, { files: validState() });
  await assert.rejects(collectSourceSnapshot(ctx, { from: "2026-11-18", to: "2026-11-01" }, NOW), /before from/);
  await assert.rejects(collectSourceSnapshot(ctx, { from: "bad", to: "2026-11-01" }, NOW), /Invalid from/);
  assert.equal(ctx.calls.length, 0);
});
