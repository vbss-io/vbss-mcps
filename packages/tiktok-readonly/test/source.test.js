import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot, HISTORY_NOTE, LIFETIME_NOTE } from "../src/source.js";
import {
  ACCESS,
  ACCOUNTS,
  apiFail,
  apiOk,
  assertHealthShape,
  assertSnapshotShape,
  CLIENT_SECRET,
  findSeries,
  healthyRoute,
  makeContext as baseContext,
  NOW,
  REFRESH,
  ROTATED,
  at,
  chain,
  iso,
  row,
  sha,
  tokenFail,
  tokenOk,
  video,
  viewOf,
} from "./helpers.js";

const ONE = [ACCOUNTS[0]];
const STATS = { follower_count: 120, following_count: 5, likes_count: 900, video_count: 12 };

function route({ stats = STATS, pages = null, videos = [] } = {}) {
  let page = 0;
  return (call) => {
    if (call.path === "/v2/oauth/token/") return tokenOk();
    if (call.path === "/v2/user/info/") return apiOk({ user: stats });
    if (pages === null) return apiOk({ videos, cursor: 1, has_more: false });
    const body = pages[Math.min(page, pages.length - 1)];
    page += 1;
    return apiOk(body);
  };
}

function writes(ctx) {
  return ctx.fs.ops.filter((op) => op[0] === "rename").length;
}

function validState(overrides = {}) {
  const entry = { accessToken: ACCESS, accessExpiresAt: iso(NOW.getTime() + 86400000), refreshToken: REFRESH, refreshExpiresAt: row().refreshExpiresAt };
  return { retro: entry, imag: entry, ...overrides };
}

function stateFiles(state) {
  const files = {};
  for (const [key, entry] of Object.entries(state ?? {})) {
    const { history = {}, ...tokenFields } = entry;
    const refreshToken = tokenFields.refreshToken ?? REFRESH;
    Object.assign(
      files,
      chain(key, row({ accessToken: null, accessExpiresAt: null, ...tokenFields, refreshToken, refreshHash: sha(refreshToken) }))
    );
    for (const [day, totals] of Object.entries(history)) files[at("history", key, `${day}.json`)] = JSON.stringify(totals);
  }
  return files;
}

function makeContext(route, { state = validState(), ...options } = {}) {
  const ctx = baseContext(route, { ...options, files: stateFiles(state) });
  return ctx;
}

function stateOf(ctx) {
  return { accounts: { retro: { history: viewOf(ctx).history }, imag: { history: viewOf(ctx, "imag").history } } };
}

test("source_health with valid credentials reports both accounts, records today's totals and leaks nothing", async () => {
  const ctx = makeContext(healthyRoute);
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.equal(health.checkedAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual(health.credential, { state: "valid", expiresAt: row().refreshExpiresAt });
  assert.equal(health.latestDataAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual(health.coverage, { from: "2026-11-18T00:00:00.000Z", to: "2026-11-18T00:00:00.000Z" });
  assert.equal(health.details.accountCount, 2);
  assert.equal(health.details["account.retro.reachable"], true);
  assert.equal(health.details["account.retro.credential"], "valid");
  assert.equal(health.details["account.retro.followers"], 120);
  assert.equal(health.details["account.imag.likes"], 900);
  assert.deepEqual(health.problems, []);
  assert.ok(ctx.calls.every((call) => call.path === "/v2/user/info/" && call.method === "GET"));
  assert.deepEqual(stateOf(ctx).accounts.retro.history["2026-11-18"], { followers: 120, likes: 900, videos: 12 });
  const text = JSON.stringify(health);
  for (const secret of [ACCESS, REFRESH, CLIENT_SECRET]) assert.ok(!text.includes(secret));
});

test("source_health is idempotent for the day: a second call does not rewrite unchanged history", async () => {
  const ctx = makeContext(healthyRoute, { state: validState({ retro: { accessToken: ACCESS, accessExpiresAt: iso(NOW.getTime() + 86400000) }, imag: { accessToken: ACCESS, accessExpiresAt: iso(NOW.getTime() + 86400000) } }) });
  await collectSourceHealth(ctx, NOW);
  const after = writes(ctx);
  await collectSourceHealth(ctx, new Date(NOW.getTime() + 60000));
  assert.equal(writes(ctx), after);
  assert.equal(Object.keys(stateOf(ctx).accounts.retro.history).length, 1);
});

test("source_health reports missing credentials as unknown without calling the network", async () => {
  const ctx = makeContext(healthyRoute, { state: null });
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.deepEqual(health.credential, { state: "unknown", expiresAt: null });
  assert.equal(ctx.calls.length, 0);
  assert.equal(health.details["account.retro.reachable"], false);
  assert.equal(health.latestDataAt, null);
  assert.deepEqual(health.coverage, { from: null, to: null });
  assert.equal(health.problems.length, 2);
  assert.match(health.problems[0], /credential missing: run the auth helper \(node src\/auth\.js retro\)/);
  assert.equal(health.details["account.retro.credential"], "unknown");
});

test("source_health flags an expired refresh token by date and an expiring one with the days left", async () => {
  const expired = makeContext(healthyRoute, { state: validState({ retro: { accessToken: ACCESS, accessExpiresAt: "2026-11-19T12:00:00.000Z", refreshExpiresAt: "2026-11-01T00:00:00.000Z" } }) });
  const expiredHealth = await collectSourceHealth(expired, NOW);
  assert.equal(expiredHealth.credential.state, "expired");
  assert.equal(expiredHealth.ok, false);
  assert.match(expiredHealth.problems[0], /credential expired/);
  assert.equal(expired.calls.length, 1);

  const soon = makeContext(healthyRoute, { state: validState({ retro: { accessToken: ACCESS, accessExpiresAt: "2026-11-19T12:00:00.000Z", refreshToken: REFRESH, refreshExpiresAt: "2026-12-08T12:00:00.000Z" } }) });
  const soonHealth = await collectSourceHealth(soon, NOW);
  assertHealthShape(soonHealth);
  assert.equal(soonHealth.credential.state, "expiring");
  assert.equal(soonHealth.credential.expiresAt, "2026-12-08T12:00:00.000Z");
  assert.equal(soonHealth.ok, true);
  assert.match(soonHealth.problems[0], /refresh token expires in 20 days/);
  assert.equal(soonHealth.details["account.retro.credential"], "expiring");
});

test("source_health maps a refresh token rejected by TikTok to expired", async () => {
  const ctx = makeContext((call) => (call.path === "/v2/oauth/token/" ? tokenFail(400, "invalid_grant", `revoked ${REFRESH}`) : healthyRoute(call)), {
    state: validState({ retro: { accessToken: "act.old-token-aaaa", accessExpiresAt: "2026-11-18T10:00:00.000Z", refreshToken: REFRESH, refreshExpiresAt: "2027-05-01T00:00:00.000Z" } }),
  });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.credential.state, "expired");
  assert.equal(health.ok, false);
  assert.equal(health.details["account.retro.credential"], "expired");
  assert.match(health.problems[0], /rejected by TikTok: run the auth helper/);
  assert.ok(!JSON.stringify(health).includes(REFRESH));
});

test("source_health bootstraps from a seed token and then learns the refresh expiry", async () => {
  const accounts = [{ ...ACCOUNTS[0], seedRefreshToken: "rft.seedseedseedseed" }];
  const tokenCtx = makeContext((call) => (call.path === "/v2/oauth/token/" ? tokenOk() : healthyRoute(call)), { state: null, accounts });
  const health = await collectSourceHealth(tokenCtx, NOW);
  assert.equal(health.ok, true);
  assert.equal(health.credential.state, "valid");
  assert.equal(health.credential.expiresAt, "2027-11-18T12:00:00.000Z");
  assert.equal(viewOf(tokenCtx).current.refreshToken, ROTATED);
  assert.equal(viewOf(tokenCtx).tokens[0].source, "seed");
});

test("source_health explains scope, stats and server problems per account", async () => {
  const scope = makeContext(() => apiFail(403, "scope_not_authorized", "no scope"), { accounts: ONE });
  const scopeHealth = await collectSourceHealth(scope, NOW);
  assert.equal(scopeHealth.ok, false);
  assert.match(scopeHealth.problems[0], /scope is not granted/);

  const down = makeContext(() => apiFail(500, "internal_error", `boom ${ACCESS}`), { accounts: ONE });
  const downHealth = await collectSourceHealth(down, NOW);
  assert.equal(downHealth.credential.state, "valid");
  assert.match(downHealth.problems[0], /stats query failed/);
  assert.ok(!JSON.stringify(downHealth).includes(ACCESS));

  const bare = makeContext(() => apiOk({ user: { follower_count: 3 } }), { accounts: ONE });
  const bareHealth = await collectSourceHealth(bare, NOW);
  assert.match(bareHealth.problems[0], /user\.info\.stats scope/);
  assert.equal(bareHealth.ok, false);

  const rejected = makeContext(() => apiFail(401, "access_token_invalid", "bad"), { accounts: ONE });
  const rejectedHealth = await collectSourceHealth(rejected, NOW);
  assert.equal(rejectedHealth.credential.state, "expired");
});

test("source_health survives an unusable state directory and failing history reads, and keeps the latest history day", async () => {
  const corrupt = makeContext(healthyRoute, { state: validState(), accounts: ONE });
  corrupt.fs.inject("readdir", "EIO");
  const corruptHealth = await collectSourceHealth(corrupt, NOW);
  assertHealthShape(corruptHealth);
  assert.equal(corruptHealth.ok, false);
  assert.equal(corruptHealth.credential.state, "unknown");
  assert.match(corruptHealth.problems.find((problem) => problem.includes("state directory")), /could not be read: EIO/);

  const flaky = makeContext(healthyRoute, { accounts: ONE });
  const failing = { ...flaky, store: { ...flaky.store, historyDays: async () => { throw new Error("history boom"); } } };
  assert.equal((await collectSourceHealth(failing, NOW)).ok, false);

  const offline = makeContext(() => apiFail(500, "internal_error", "down"), {
    accounts: ONE,
    state: validState({ retro: { accessToken: ACCESS, accessExpiresAt: "2026-11-19T12:00:00.000Z", refreshToken: REFRESH, history: { "2026-11-10": { followers: 1, likes: 1, videos: 1 }, "2026-11-16": { followers: 2, likes: 2, videos: 2 } } } }),
  });
  const offlineHealth = await collectSourceHealth(offline, NOW);
  assert.equal(offlineHealth.latestDataAt, "2026-11-16T00:00:00.000Z");
  assert.equal(offlineHealth.coverage.from, "2026-11-10T00:00:00.000Z");
  assert.equal(offlineHealth.credential.state, "valid");
  assert.equal(offlineHealth.credential.expiresAt, row().refreshExpiresAt);
});

test("source_health mixes account states into the worst credential", async () => {
  const ctx = makeContext(healthyRoute, { state: validState({ imag: { accessToken: ACCESS, accessExpiresAt: "2026-11-19T12:00:00.000Z", refreshExpiresAt: "2026-10-01T00:00:00.000Z" } }) });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.credential.state, "expired");
  assert.equal(health.credential.expiresAt, "2026-10-01T00:00:00.000Z");
  assert.equal(health.details["account.retro.reachable"], true);
  assert.equal(health.details["account.imag.reachable"], false);
});

test("source_snapshot builds daily series from the history with today partial and missing days unknown", async () => {
  const state = validState({
    retro: {
      accessToken: ACCESS,
      accessExpiresAt: "2026-11-19T12:00:00.000Z",
      refreshToken: REFRESH,
      history: { "2026-11-16": { followers: 100, likes: 800, videos: 11 }, "2026-11-17": { followers: 110, likes: 850, videos: 12 } },
    },
  });
  const ctx = makeContext(route(), { accounts: ONE, state });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-14", to: "2026-11-19" }, NOW);
  assertSnapshotShape(snapshot);
  const followers = findSeries(snapshot, "retro", "followers");
  assert.deepEqual(followers.dimensions, { project: "proj-retro", account: "retro" });
  assert.equal(followers.unit, "followers");
  assert.deepEqual(
    followers.points.map((point) => [point.from, point.value, point.completeness]),
    [
      ["2026-11-14", null, "unknown"],
      ["2026-11-15", null, "unknown"],
      ["2026-11-16", 100, "complete"],
      ["2026-11-17", 110, "complete"],
      ["2026-11-18", 120, "partial"],
      ["2026-11-19", null, "unknown"],
    ]
  );
  assert.equal(findSeries(snapshot, "retro", "likes_total").points[4].value, 900);
  assert.equal(findSeries(snapshot, "retro", "videos").points[2].value, 11);
  assert.ok(snapshot.notes.includes(HISTORY_NOTE));
  assert.ok(snapshot.notes.includes(LIFETIME_NOTE));
  assert.ok(snapshot.notes.some((note) => note.includes("UTC time zone")));
  assert.equal(snapshot.rawRef, null);
});

test("source_snapshot writes today's history once and keeps earlier days untouched", async () => {
  const ctx = makeContext(route(), { accounts: ONE });
  await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  const first = writes(ctx);
  await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, new Date(NOW.getTime() + 3600000));
  assert.equal(writes(ctx), first);
  ctx.clock.ms += 86400000;
  const next = new Date(NOW.getTime() + 86400000);
  await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-19" }, next);
  assert.deepEqual(Object.keys(stateOf(ctx).accounts.retro.history), ["2026-11-18", "2026-11-19"]);
});

test("source_snapshot sums lifetime counters per publication month and marks the current month partial", async () => {
  const videos = [
    video("2026-11-10T10:00:00Z", { view_count: 1000, like_count: 100, comment_count: 10, share_count: 5 }),
    video("2026-11-02T10:00:00Z", { view_count: 500, like_count: 50, comment_count: 4, share_count: 2 }),
    video("2026-10-05T10:00:00Z", { view_count: 200, like_count: 20, comment_count: 1, share_count: 0 }),
  ];
  const ctx = makeContext(route({ videos }), { accounts: ONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-08-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const point = (metric, index) => {
    const found = findSeries(snapshot, "retro", metric).points[index];
    return [found.from, found.to, found.value, found.completeness];
  };
  assert.deepEqual(point("videos_published", 0), ["2026-08-01", "2026-08-31", 0, "complete"]);
  assert.deepEqual(point("videos_published", 2), ["2026-10-01", "2026-10-31", 1, "complete"]);
  assert.deepEqual(point("videos_published", 3), ["2026-11-01", "2026-11-18", 2, "partial"]);
  assert.deepEqual(point("video_views", 3), ["2026-11-01", "2026-11-18", 1500, "partial"]);
  assert.equal(point("video_likes", 3)[2], 150);
  assert.equal(point("video_comments", 3)[2], 14);
  assert.equal(point("video_shares", 3)[2], 7);
  assert.equal(point("video_views", 2)[2], 200);
  assert.equal(findSeries(snapshot, "retro", "video_views").unit, "views");
  assert.equal(findSeries(snapshot, "retro", "video_shares").unit, "shares");
  assert.ok(!JSON.stringify(snapshot).includes("secret"));
  assert.ok(ctx.calls.filter((call) => call.path === "/v2/video/list/").every((call) => call.method === "POST"));
});

test("a month with a video younger than 7 days is partial even when it is over", async () => {
  const now = new Date("2026-11-03T12:00:00Z");
  const videos = [video("2026-10-30T10:00:00Z"), video("2026-09-20T10:00:00Z")];
  const ctx = makeContext(route({ videos }), { accounts: ONE, now });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-10-31" }, now);
  const published = findSeries(snapshot, "retro", "videos_published").points;
  assert.deepEqual(published.map((point) => [point.value, point.completeness]), [[1, "complete"], [1, "partial"]]);
});

test("a counter missing from a video makes that month's sum unknown instead of 0", async () => {
  const videos = [video("2026-10-05T10:00:00Z", { share_count: undefined }), video("2026-10-06T10:00:00Z")];
  const ctx = makeContext(route({ videos }), { accounts: ONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.deepEqual(findSeries(snapshot, "retro", "video_shares").points[0], { from: "2026-10-01", to: "2026-10-31", value: null, completeness: "unknown" });
  assert.equal(findSeries(snapshot, "retro", "video_views").points[0].value, 200);
});

test("a truncated video list makes the month of the oldest video read and older months unknown", async () => {
  const days = [10, 7, 4, 1].map((day) => `2026-11-${String(day).padStart(2, "0")}T10:00:00Z`).concat(["2026-10-29", "2026-10-26", "2026-10-23", "2026-10-20", "2026-10-17", "2026-10-14"].map((day) => `${day}T10:00:00Z`));
  const pages = days.map((iso, index) => ({ videos: [video(iso)], cursor: index + 1, has_more: true }));
  const ctx = makeContext(route({ pages }), { accounts: ONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-08-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const published = findSeries(snapshot, "retro", "videos_published").points;
  assert.deepEqual(published.map((point) => [point.value, point.completeness]), [
    [null, "unknown"],
    [null, "unknown"],
    [null, "unknown"],
    [4, "partial"],
  ]);
  assert.ok(snapshot.notes.some((note) => note.includes("video list truncated after 10 pages")));
  assert.equal(ctx.calls.filter((call) => call.path === "/v2/video/list/").length, 10);
});

test("a truncated list with no readable video leaves every month unknown", async () => {
  const ctx = makeContext(route({ pages: [{ videos: [{ id: "" }], cursor: 1, has_more: true }, { videos: [], cursor: 2, has_more: true }] }), { accounts: ONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assert.ok(findSeries(snapshot, "retro", "videos_published").points.every((point) => point.value === null));
  assert.ok(snapshot.notes.some((note) => note.includes("1 videos with an unrecognized id or creation time")));
});

test("the list is read to the end even after it passed the start of the range, and stays complete", async () => {
  const pages = [
    { videos: [video("2026-11-10T10:00:00Z")], cursor: 1, has_more: true },
    { videos: [video("2026-10-10T10:00:00Z")], cursor: 2, has_more: true },
    { videos: [video("2026-01-01T10:00:00Z")], cursor: 3, has_more: false },
  ];
  const ctx = makeContext(route({ pages }), { accounts: ONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.equal(ctx.calls.filter((call) => call.path === "/v2/video/list/").length, 3);
  assert.deepEqual(findSeries(snapshot, "retro", "videos_published").points.map((point) => point.value), [1]);
  assert.ok(!snapshot.notes.some((note) => note.includes("truncated")));
});

test("months and days follow the configured time zone", async () => {
  const now = new Date("2026-11-18T02:00:00Z");
  const videos = [video("2026-11-01T01:00:00Z")];
  const ctx = makeContext(route({ videos }), { accounts: ONE, now, timezone: "America/Sao_Paulo" });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-17" }, now);
  const published = findSeries(snapshot, "retro", "videos_published").points;
  assert.deepEqual(published.map((point) => point.value), [1, 0]);
  assert.deepEqual(Object.keys(stateOf(ctx).accounts.retro.history), ["2026-11-17"]);
  const followers = findSeries(snapshot, "retro", "followers").points;
  assert.equal(followers.at(-1).completeness, "partial");
  assert.ok(snapshot.notes.some((note) => note.includes("America/Sao_Paulo")));
});

test("failures degrade to unknown with a note instead of 0", async () => {
  const videoFailure = makeContext((call) => (call.path === "/v2/video/list/" ? apiFail(500, "internal_error", `boom ${ACCESS}`) : route()(call)), { accounts: ONE });
  const snapshot = await collectSourceSnapshot(videoFailure, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.ok(findSeries(snapshot, "retro", "video_views").points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.equal(findSeries(snapshot, "retro", "followers").points.at(-1).value, 120);
  assert.ok(snapshot.notes.some((note) => note.includes("video list query failed")));
  assert.ok(!JSON.stringify(snapshot).includes(ACCESS));

  const statsFailure = makeContext((call) => (call.path === "/v2/user/info/" ? apiFail(500, "internal_error", "down") : route()(call)), { accounts: ONE });
  const partial = await collectSourceSnapshot(statsFailure, { from: "2026-11-17", to: "2026-11-18" }, NOW);
  assert.equal(findSeries(partial, "retro", "followers").points[1].value, null);
  assert.ok(partial.notes.some((note) => note.includes("stats query failed")));
  assert.ok(findSeries(partial, "retro", "videos_published").points[0].value === 0);

  const unreadable = makeContext(route(), { accounts: ONE });
  unreadable.store.historyDays = async () => {
    throw new Error("state directory could not be read: EIO");
  };
  const broken = await collectSourceSnapshot(unreadable, { from: "2026-11-17", to: "2026-11-18" }, NOW);
  assert.ok(broken.notes.some((note) => note.includes("history unavailable")));
  assert.ok(findSeries(broken, "retro", "followers").points.every((point) => point.value === null));
});

test("a missing or rejected credential gives one hint and unknown content series without fetching videos", async () => {
  const missing = makeContext(route(), { accounts: ONE, state: null });
  const snapshot = await collectSourceSnapshot(missing, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(missing.calls.length, 0);
  const hints = snapshot.notes.filter((note) => note.includes("node src/auth.js retro"));
  assert.equal(hints.length, 1);
  assert.ok(findSeries(snapshot, "retro", "video_likes").points.every((point) => point.value === null));

  const rejected = makeContext((call) => (call.path === "/v2/oauth/token/" ? tokenFail(400, "invalid_grant", "revoked") : route()(call)), {
    accounts: ONE,
    state: validState({ retro: { accessToken: "act.old-token-aaaa", accessExpiresAt: "2026-11-18T10:00:00.000Z", refreshToken: REFRESH } }),
  });
  const result = await collectSourceSnapshot(rejected, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assert.equal(rejected.calls.filter((call) => call.path === "/v2/video/list/").length, 0);
  assert.ok(result.notes.some((note) => note.includes("auth helper")));
});

test("the snapshot covers every configured account sorted, with a stable revision", async () => {
  const state = validState({
    retro: { accessToken: "act.retro-access-token-aaaa", accessExpiresAt: "2026-11-19T12:00:00.000Z", refreshToken: REFRESH },
    imag: { accessToken: "act.imag-access-token-bbbbb", accessExpiresAt: "2026-11-19T12:00:00.000Z", refreshToken: REFRESH },
  });
  const accountRoute = (call) => {
    const imag = call.headers.Authorization.includes("imag");
    if (call.path === "/v2/user/info/") return apiOk({ user: { follower_count: imag ? 50 : 120, following_count: 1, likes_count: 7, video_count: 2 } });
    return apiOk({ videos: [video(imag ? "2026-11-05T10:00:00Z" : "2026-11-06T10:00:00Z")], cursor: 1, has_more: false });
  };
  const ctx = makeContext(accountRoute, { state });
  const first = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(first);
  assert.equal(first.series.length, 2 * 8);
  const keys = first.series.map((item) => `${item.dimensions.project}|${item.dimensions.account}|${item.metric}`);
  assert.deepEqual(keys, [...keys].sort());
  assert.equal(findSeries(first, "imag", "followers").points.at(-1).value, 50);
  assert.equal(findSeries(first, "imag", "followers").dimensions.project, "proj-imag");
  const second = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, new Date(NOW.getTime() + 120000));
  assert.equal(second.revision, first.revision);
  assert.notEqual(second.generatedAt, first.generatedAt);
  assert.deepEqual(first.period, { from: "2026-11-01T00:00:00.000Z", to: "2026-11-18T23:59:59.000Z" });
  const changed = makeContext(
    (call) => (call.path === "/v2/user/info/" ? apiOk({ user: { follower_count: 999, following_count: 1, likes_count: 7, video_count: 2 } }) : accountRoute(call)),
    { state }
  );
  assert.notEqual((await collectSourceSnapshot(changed, { from: "2026-11-01", to: "2026-11-18" }, NOW)).revision, first.revision);
});

test("an invalid range is rejected before any call", async () => {
  const ctx = makeContext(route(), { accounts: ONE });
  await assert.rejects(collectSourceSnapshot(ctx, { from: "2026-11-18", to: "2026-11-01" }, NOW), /before from/);
  await assert.rejects(collectSourceSnapshot(ctx, { from: "x", to: "2026-11-01" }, NOW), /Invalid from/);
  assert.equal(ctx.calls.length, 0);
});

test("credential.state is always one of the four values the Hub parser accepts, in every scenario", async () => {
  const allowed = ["valid", "expiring", "expired", "unknown"];
  const expiringEntry = { accessToken: ACCESS, accessExpiresAt: "2026-11-19T12:00:00.000Z", refreshToken: REFRESH, refreshExpiresAt: "2026-12-01T00:00:00.000Z" };
  const scenarios = [
    { expected: "valid", ctx: makeContext(healthyRoute) },
    { expected: "expiring", ctx: makeContext(healthyRoute, { state: validState({ retro: expiringEntry, imag: expiringEntry }) }) },
    { expected: "expired", ctx: makeContext(healthyRoute, { state: validState({ retro: { accessToken: ACCESS, accessExpiresAt: "2026-11-19T12:00:00.000Z", refreshExpiresAt: "2026-01-01T00:00:00.000Z" } }) }) },
    { expected: "unknown", ctx: makeContext(healthyRoute, { state: null }) },
  ];
  const corrupt = makeContext(healthyRoute);
  corrupt.fs.inject("readdir", "EIO");
  scenarios.push({ expected: "unknown", ctx: corrupt });
  for (const { expected, ctx } of scenarios) {
    const health = await collectSourceHealth(ctx, NOW);
    assertHealthShape(health);
    assert.ok(allowed.includes(health.credential.state));
    assert.equal(health.credential.state, expected);
    assert.ok(!JSON.stringify(health).includes('"missing"'));
    for (const [name, value] of Object.entries(health.details)) {
      if (name.endsWith(".credential")) assert.ok(allowed.includes(value), `${name}=${value}`);
    }
  }
});

test("a month entirely after today is unknown, never 0 or partial", async () => {
  const videos = [video("2026-11-10T10:00:00Z")];
  const ctx = makeContext(route({ videos }), { accounts: ONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2027-01-31" }, NOW);
  assertSnapshotShape(snapshot);
  for (const metric of ["videos_published", "video_views", "video_likes", "video_comments", "video_shares"]) {
    const points = findSeries(snapshot, "retro", metric).points;
    assert.deepEqual(points.map((point) => point.from), ["2026-11-01", "2026-12-01", "2027-01-01"]);
    assert.equal(points[0].completeness, "partial");
    for (const future of points.slice(1)) assert.deepEqual([future.value, future.completeness], [null, "unknown"]);
  }
  assert.equal(findSeries(snapshot, "retro", "videos_published").points[0].value, 1);

  const clipped = await collectSourceSnapshot(ctx, { from: "2026-11-25", to: "2026-11-30" }, NOW);
  assert.ok(findSeries(clipped, "retro", "videos_published").points.every((point) => point.value === null && point.completeness === "unknown"));

  const tomorrow = await collectSourceSnapshot(ctx, { from: "2026-11-19", to: "2026-11-19" }, NOW);
  assert.equal(findSeries(tomorrow, "retro", "videos_published").points[0].value, null);
  const todayOnly = await collectSourceSnapshot(ctx, { from: "2026-11-18", to: "2026-11-18" }, NOW);
  assert.deepEqual(findSeries(todayOnly, "retro", "videos_published").points[0], { from: "2026-11-18", to: "2026-11-18", value: 0, completeness: "partial" });
});

function backingOff(extra = {}) {
  const ctx = makeContext(route(), {
    accounts: ONE,
    state: validState({ retro: { accessToken: ACCESS, accessExpiresAt: iso(NOW.getTime() - 1000), refreshToken: REFRESH, refreshExpiresAt: row().refreshExpiresAt } }),
    ...extra,
  });
  ctx.fs.files.set(at("refresh", "retro", "1"), "{}");
  ctx.fs.mtimes.set(at("refresh", "retro", "1"), ctx.clock.ms - 60 * 60000);
  ctx.fs.files.set(at("refresh", "retro", "1.failed"), JSON.stringify({ attempt: 0, at: "x", error: "rate limited" }));
  ctx.fs.mtimes.set(at("refresh", "retro", "1.failed"), ctx.clock.ms - 1000);
  return ctx;
}

test("while a refresh is backing off the credential is unknown with the next attempt time, never valid", async () => {
  const ctx = backingOff();
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
  assert.equal(health.details["account.retro.credential"], "unknown");
  assert.equal(health.details["account.retro.reachable"], false);
  assert.match(health.problems[0], /pending \(rate limited, next attempt at 2026-11-18T12:04:59\.000Z\): no TikTok call was made/);
  assert.equal(ctx.calls.length, 0);
});

test("a snapshot with a pending refresh skips the video list, keeps one note and answers unknown", async () => {
  const ctx = backingOff();
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(ctx.calls.length, 0);
  assert.equal(snapshot.notes.filter((note) => note.includes("stats query failed")).length, 1);
  assert.ok(!snapshot.notes.some((note) => note.includes("video list query failed")));
  assert.ok(findSeries(snapshot, "retro", "video_views").points.every((point) => point.value === null));
});

test("a snapshot resolves the token once per account, however many pages it reads", async () => {
  const pages = Array.from({ length: 10 }, (_, index) => ({ videos: [video(`2026-11-${String(17 - index).padStart(2, "0")}T10:00:00Z`)], cursor: index + 1, has_more: true }));
  const ctx = makeContext(route({ pages }), { accounts: ONE });
  await collectSourceSnapshot(ctx, { from: "2026-08-01", to: "2026-11-18" }, NOW);
  assert.equal(ctx.calls.filter((call) => call.path === "/v2/video/list/").length, 10);
  assert.equal(ctx.fs.ops.filter((op) => op[0] === "readdir" && op[1] === at("tokens", "retro")).length, 1);
});

test("a credential failure in a snapshot note names the auth helper exactly once", async () => {
  const missing = makeContext(route(), { accounts: ONE, state: null });
  const snapshot = await collectSourceSnapshot(missing, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  const notes = snapshot.notes.filter((note) => note.includes("auth helper"));
  assert.equal(notes.length, 1);
  assert.equal(notes[0].split("auth helper").length - 1, 1);
});
