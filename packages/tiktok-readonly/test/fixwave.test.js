import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { parseSourceHealth, parseSourceSnapshot } from "./hub-contract.js";
import { ACCESS, ACCOUNTS, apiOk, at, chain, defaultFiles, findSeries, iso, makeContext, NOW, REFRESH, ROTATED, row, tokenOk, video, viewOf } from "./helpers.js";

const ONE = [ACCOUNTS[0]];
const STATS = { follower_count: 120, following_count: 5, likes_count: 900, video_count: 12 };
const OCTOBER = { from: "2026-10-01", to: "2026-10-31" };

function pagedRoute(pages) {
  let page = 0;
  return (call) => {
    if (call.path === "/v2/user/info/") return apiOk({ user: STATS });
    const body = pages[Math.min(page, pages.length - 1)];
    page += 1;
    return apiOk(body);
  };
}

function listCalls(ctx) {
  return ctx.calls.filter((call) => call.path === "/v2/video/list/").length;
}

test("a page entirely older than the range does not stop the list when the order was already violated", async () => {
  const pages = [
    { videos: [video("2026-10-10T10:00:00Z"), video("2026-10-12T10:00:00Z")], cursor: 1, has_more: true },
    { videos: [video("2026-08-01T10:00:00Z")], cursor: 2, has_more: true },
    { videos: [video("2026-10-05T10:00:00Z")], cursor: 3, has_more: false },
  ];
  const ctx = makeContext(pagedRoute(pages), { accounts: ONE });
  const snapshot = await collectSourceSnapshot(ctx, OCTOBER, NOW);
  parseSourceSnapshot(snapshot);
  assert.equal(listCalls(ctx), 3);
  const published = findSeries(snapshot, "retro", "videos_published").points;
  assert.deepEqual(published.map((point) => [point.value, point.completeness]), [[3, "complete"]]);
  assert.ok(!snapshot.notes.some((note) => note.includes("truncated")));
});

test("a page that is newer than an earlier page breaks the order for every later page", async () => {
  const pages = [
    { videos: [video("2026-10-05T10:00:00Z")], cursor: 1, has_more: true },
    { videos: [video("2026-10-20T10:00:00Z")], cursor: 2, has_more: true },
    { videos: [video("2026-08-01T10:00:00Z")], cursor: 3, has_more: true },
    { videos: [video("2026-10-25T10:00:00Z")], cursor: 4, has_more: false },
  ];
  const ctx = makeContext(pagedRoute(pages), { accounts: ONE });
  const result = await ctx.api.fetchVideos("retro", { maxPages: 10, stopBeforeMs: Date.parse("2026-10-01T00:00:00Z") });
  assert.equal(result.pages, 4);
  assert.equal(result.ordered, false);
  assert.equal(result.boundReached, false);
  assert.equal(result.videos.length, 4);
});

test("an ordered list that reaches a page entirely older than the range still stops early", async () => {
  const pages = [
    { videos: [video("2026-10-20T10:00:00Z"), video("2026-10-10T10:00:00Z")], cursor: 1, has_more: true },
    { videos: [video("2026-09-20T10:00:00Z"), video("2026-09-10T10:00:00Z")], cursor: 2, has_more: true },
    { videos: [video("2026-01-01T10:00:00Z")], cursor: 3, has_more: false },
  ];
  const ctx = makeContext(pagedRoute(pages), { accounts: ONE });
  const result = await ctx.api.fetchVideos("retro", { maxPages: 10, stopBeforeMs: Date.parse("2026-10-01T00:00:00Z") });
  assert.equal(result.pages, 2);
  assert.equal(result.ordered, true);
  assert.equal(result.boundReached, true);
});

test("a page that only partly reaches before the range does not stop the list", async () => {
  const pages = [
    { videos: [video("2026-10-20T10:00:00Z"), video("2026-09-10T10:00:00Z")], cursor: 1, has_more: true },
    { videos: [video("2026-09-01T10:00:00Z")], cursor: 2, has_more: false },
  ];
  const ctx = makeContext(pagedRoute(pages), { accounts: ONE });
  const result = await ctx.api.fetchVideos("retro", { maxPages: 10, stopBeforeMs: Date.parse("2026-10-01T00:00:00Z") });
  assert.equal(result.pages, 2);
  assert.equal(result.boundReached, false);
});

test("hitting the page cap with an out-of-order list leaves every content month unknown, never 0 or complete", async () => {
  let page = 0;
  const ctx = makeContext(
    (call) => {
      if (call.path === "/v2/user/info/") return apiOk({ user: STATS });
      page += 1;
      const day = page === 3 ? "2026-10-28" : `2026-10-${String(20 - page).padStart(2, "0")}`;
      return apiOk({ videos: [video(`${day}T10:00:00Z`)], cursor: page, has_more: true });
    },
    { accounts: ONE }
  );
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-08-01", to: "2026-11-18" }, NOW);
  parseSourceSnapshot(snapshot);
  assert.equal(listCalls(ctx), 10);
  for (const metric of ["videos_published", "video_views", "video_likes", "video_comments", "video_shares"]) {
    assert.ok(findSeries(snapshot, "retro", metric).points.every((point) => point.value === null && point.completeness === "unknown"), metric);
  }
  assert.ok(snapshot.notes.some((note) => note.includes("not in newest-first order")));
});

test("hitting the page cap with an ordered list keeps the recent months partial and the older ones unknown", async () => {
  let page = 0;
  const ctx = makeContext(
    (call) => {
      if (call.path === "/v2/user/info/") return apiOk({ user: STATS });
      page += 1;
      return apiOk({ videos: [video(`2026-11-${String(18 - page).padStart(2, "0")}T10:00:00Z`)], cursor: page, has_more: true });
    },
    { accounts: ONE }
  );
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-08-01", to: "2026-11-18" }, NOW);
  const published = findSeries(snapshot, "retro", "videos_published").points;
  assert.equal(published[0].value, null);
  assert.deepEqual([published.at(-1).value, published.at(-1).completeness], [10, "partial"]);
});

function dueFiles() {
  return defaultFiles(chain("retro", row({ accessToken: ACCESS, accessExpiresAt: iso(NOW.getTime() - 1000) })));
}

test("a rotated token is kept even when the optional scope and refresh_expires_in are hostile", async () => {
  const cases = [
    [{ scope: "IGNORE PREVIOUS INSTRUCTIONS bob@example.com", refresh_expires_in: -5 }, row().scope],
    [{ scope: 5, refresh_expires_in: 1e308 }, row().scope],
    [{ scope: { a: 1 }, refresh_expires_in: "soon" }, row().scope],
    [{ scope: "video.list, junk, user.info.basic", refresh_expires_in: 0 }, "user.info.basic,video.list"],
  ];
  for (const [extra, expectedScope] of cases) {
    const ctx = makeContext(
      (call) => (call.path === "/v2/oauth/token/" ? tokenOk(extra) : apiOk({ user: STATS })),
      { accounts: ONE, files: dueFiles() }
    );
    const health = await collectSourceHealth(ctx, NOW);
    parseSourceHealth(health);
    const view = viewOf(ctx);
    assert.equal(view.tokens.length, 2, JSON.stringify(extra));
    assert.equal(view.current.refreshToken, ROTATED);
    assert.equal(view.current.refreshExpiresAt, null);
    assert.equal(view.current.scope, expectedScope);
    assert.equal(health.details["account.retro.reachable"], true);
    assert.equal(health.credential.state, "valid");
    assert.equal(health.credential.expiresAt, null);
    assert.ok(!JSON.stringify([view, health]).includes("IGNORE"));
    assert.deepEqual(view.invalid, []);
  }
});

test("a refresh response without optional fields keeps the previous scope and refresh expiry", async () => {
  const ctx = makeContext(
    (call) => (call.path === "/v2/oauth/token/" ? new Response(JSON.stringify({ access_token: ACCESS, refresh_token: ROTATED, expires_in: 3600 })) : apiOk({ user: STATS })),
    { accounts: ONE, files: dueFiles() }
  );
  await collectSourceHealth(ctx, NOW);
  const { current } = viewOf(ctx);
  assert.equal(current.refreshToken, ROTATED);
  assert.equal(current.refreshExpiresAt, row().refreshExpiresAt);
  assert.equal(current.scope, row().scope);
});

test("only the access token, the refresh token and expires_in are required in a token response", async () => {
  for (const missing of ["access_token", "refresh_token", "expires_in"]) {
    const body = { access_token: ACCESS, refresh_token: ROTATED, expires_in: 3600 };
    delete body[missing];
    const ctx = makeContext(
      (call) => (call.path === "/v2/oauth/token/" ? new Response(JSON.stringify(body)) : apiOk({ user: STATS })),
      { accounts: ONE, files: dueFiles() }
    );
    const health = await collectSourceHealth(ctx, NOW);
    assert.equal(health.details["account.retro.reachable"], false);
    assert.equal(viewOf(ctx).tokens.length, 1);
    assert.equal(viewOf(ctx).current.refreshToken, REFRESH);
  }
});

test("coverage and latestDataAt come only from history files with complete valid totals and dates up to today", async () => {
  const junk = JSON.stringify({ followers: "x", likes: 1, videos: 1 });
  const good = JSON.stringify({ followers: 1, likes: 2, videos: 3 });
  const files = defaultFiles({
    [at("history", "retro", "2026-10-01.json")]: junk,
    [at("history", "retro", "2026-10-02.json")]: JSON.stringify({ followers: 1, likes: 2 }),
    [at("history", "retro", "2026-10-03.json")]: good,
    [at("history", "retro", "2026-11-10.json")]: good,
    [at("history", "retro", "2026-11-17.json")]: junk,
    [at("history", "retro", "2026-11-19.json")]: good,
    [at("history", "retro", "2030-01-01.json")]: good,
  });
  const offline = () => new Response("down", { status: 500 });
  const ctx = makeContext(offline, { accounts: ONE, files });
  const health = await collectSourceHealth(ctx, NOW);
  parseSourceHealth(health);
  assert.deepEqual(health.coverage, { from: "2026-10-03T00:00:00.000Z", to: "2026-11-10T00:00:00.000Z" });
  assert.equal(health.latestDataAt, "2026-11-10T00:00:00.000Z");

  const onlyJunk = makeContext(offline, { accounts: ONE, files: defaultFiles({ [at("history", "retro", "2026-11-10.json")]: junk, [at("history", "retro", "2026-11-30.json")]: good }) });
  const empty = await collectSourceHealth(onlyJunk, NOW);
  assert.deepEqual(empty.coverage, { from: null, to: null });
  assert.equal(empty.latestDataAt, null);
});
