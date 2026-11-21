import { test } from "node:test";
import assert from "node:assert/strict";
import { exchangeAuthorizationCode, MAX_PAGE_SIZE, refreshAccessToken, tokenRecord, VIDEO_FIELDS } from "../src/tiktok.js";
import { createClient } from "../src/client.js";
import { ACCESS, apiFail, apiOk, CLIENT_KEY, CLIENT_SECRET, makeContext, makeFetch, NOW, REDIRECT_URI, REFRESH, ROTATED, tokenOk, video } from "./helpers.js";

const NOW_MS = NOW.getTime();

test("tokenRecord converts lifetimes with the clock, keeps the previous refresh token and demands an access token", () => {
  const record = tokenRecord(
    { access_token: ACCESS, expires_in: 3600, refresh_token: ROTATED, refresh_expires_in: 86400, scope: "video.list, user.info.basic, a, b" },
    NOW_MS
  );
  assert.deepEqual(record, {
    accessToken: ACCESS,
    accessExpiresAt: "2026-11-18T13:00:00.000Z",
    refreshToken: ROTATED,
    refreshExpiresAt: "2026-11-19T12:00:00.000Z",
    scope: "user.info.basic,video.list",
  });
  const kept = tokenRecord({ access_token: ACCESS, expires_in: 7200, refresh_token: ROTATED }, NOW_MS, { refreshToken: REFRESH, refreshExpiresAt: "2027-01-01T00:00:00.000Z", scope: "old" });
  assert.equal(kept.refreshToken, ROTATED);
  assert.equal(kept.refreshExpiresAt, "2027-01-01T00:00:00.000Z");
  assert.equal(kept.scope, "old");
  assert.equal(kept.accessExpiresAt, "2026-11-18T14:00:00.000Z");
  const bare = tokenRecord({ access_token: ACCESS, expires_in: 60, refresh_token: ROTATED }, NOW_MS);
  assert.deepEqual([bare.refreshToken, bare.refreshExpiresAt, bare.scope], [ROTATED, null, null]);
  const shape = (error) => error.message === "unrecognized response shape (oauth token)";
  assert.throws(() => tokenRecord({}, NOW_MS), shape);
  assert.throws(() => tokenRecord(null, NOW_MS), shape);
  assert.throws(() => tokenRecord({ access_token: ACCESS }, NOW_MS), shape);
  assert.throws(() => tokenRecord({ access_token: ACCESS, expires_in: 60, refresh_token: "" }, NOW_MS), shape);
  assert.throws(() => tokenRecord({ access_token: ACCESS, expires_in: 60 }, NOW_MS), shape);
});

test("user stats send the documented fields with a bearer token and null what is missing", async () => {
  const ctx = makeContext(() => apiOk({ user: { follower_count: 7, likes_count: null, display_name: "someone", bio_description: "bio" } }));
  const stats = await ctx.api.fetchUserStats("retro");
  assert.deepEqual(stats, { follower_count: 7, following_count: null, likes_count: null, video_count: null });
  const call = ctx.calls[0];
  assert.equal(call.method, "GET");
  assert.equal(call.query.fields, "follower_count,following_count,likes_count,video_count");
  assert.equal(call.headers.Authorization, `Bearer ${ACCESS}`);
  const bare = makeContext(() => apiOk({ user: {} }));
  assert.equal((await bare.api.fetchUserStats("retro")).follower_count, null);
  const empty = makeContext(() => apiOk({}));
  await assert.rejects(empty.api.fetchUserStats("retro"), (error) => error.message === "unrecognized response shape (user info)");
  assert.throws(() => empty.api.fetchUserStats("ghost"), /not configured/);
});

test("scope errors and other API errors pass through the token manager untouched", async () => {
  const scoped = makeContext(() => apiFail(403, "scope_not_authorized", "no scope"));
  const error = await scoped.api.fetchUserStats("retro").catch((caught) => caught);
  assert.equal(error.code, "scope_not_authorized");
  assert.equal(scoped.calls.length, 1);
});

test("video list paginates with the cursor until has_more is false and never asks for titles", async () => {
  const pages = [
    { videos: [video("2026-11-10T10:00:00Z"), video("2026-11-09T10:00:00Z")], cursor: 1000, has_more: true },
    { videos: [video("2026-11-08T10:00:00Z")], cursor: 2000, has_more: true },
    { videos: [video("2026-11-07T10:00:00Z")], cursor: 3000, has_more: false },
  ];
  const ctx = makeContext((call, index) => apiOk(pages[index - 1]));
  const result = await ctx.api.fetchVideos("retro", { limit: 20, maxPages: 5 });
  assert.equal(result.pages, 3);
  assert.equal(result.videos.length, 4);
  assert.equal(result.hasMore, false);
  assert.equal(result.nextCursor, null);
  assert.equal(result.skipped, 0);
  assert.deepEqual(ctx.calls.map((call) => call.json.cursor), [undefined, 1000, 2000]);
  assert.ok(ctx.calls.every((call) => call.method === "POST" && call.json.max_count === 20));
  const fields = ctx.calls[0].query.fields.split(",");
  assert.deepEqual(fields, VIDEO_FIELDS);
  assert.ok(!fields.includes("title") && !fields.includes("video_description"));
  const first = result.videos[0];
  assert.deepEqual(Object.keys(first).sort(), ["comment_count", "create_time", "duration", "id", "like_count", "share_count", "view_count"]);
  assert.equal(first.create_time, "2026-11-10T10:00:00.000Z");
  assert.ok(!JSON.stringify(result).includes("secret"));
});

test("video list honors the page and size caps and exposes the cursor to continue", async () => {
  const ctx = makeContext((call, index) => apiOk({ videos: [video(`2026-11-${String(20 - index).padStart(2, "0")}T10:00:00Z`)], cursor: index * 10, has_more: true }));
  const result = await ctx.api.fetchVideos("retro", { limit: 500, maxPages: 99, cursor: 5 });
  assert.equal(result.pages, 10);
  assert.equal(result.hasMore, true);
  assert.equal(result.nextCursor, 100);
  assert.equal(ctx.calls[0].json.cursor, 5);
  assert.equal(ctx.calls[0].json.max_count, MAX_PAGE_SIZE);
  const tiny = makeContext(() => apiOk({ videos: [], cursor: 1, has_more: false }));
  await tiny.api.fetchVideos("retro", { limit: 0, maxPages: 0 });
  assert.equal(tiny.calls.length, 1);
  assert.equal(tiny.calls[0].json.max_count, 1);
  const defaults = makeContext(() => apiOk({ videos: [], has_more: false }));
  const empty = await defaults.api.fetchVideos("retro");
  assert.deepEqual(empty.videos, []);
  assert.equal(defaults.calls[0].json.max_count, MAX_PAGE_SIZE);
});

test("video list stops when the cursor does not advance, and skips videos without id or time", async () => {
  const stalled = makeContext(() => apiOk({ videos: [video("2026-11-10T10:00:00Z")], cursor: 7, has_more: true }));
  const result = await stalled.api.fetchVideos("retro", { maxPages: 5, cursor: 7 });
  assert.equal(result.pages, 1);
  assert.equal(result.hasMore, true);
  assert.equal(result.nextCursor, null);
  const noCursor = makeContext(() => apiOk({ videos: [], has_more: true }));
  assert.equal((await noCursor.api.fetchVideos("retro", { maxPages: 5 })).pages, 1);
  const messy = makeContext(() =>
    apiOk({
      videos: [
        video("2026-11-10T10:00:00Z", { duration: "long", view_count: undefined }),
        { id: "", create_time: 1700000000 },
        { id: "12345", create_time: 0 },
        { id: "99999", create_time: 1700000000 },
        null,
        { id: "12345" },
        { id: 12345, create_time: 1700000000 },
      ],
      has_more: false,
    })
  );
  const parsed = await messy.api.fetchVideos("retro");
  assert.equal(parsed.skipped, 5);
  assert.equal(parsed.videos.length, 2);
  assert.equal(parsed.degraded, 2);
  assert.equal(parsed.videos[0].duration, null);
  assert.equal(parsed.videos[0].view_count, null);
  assert.equal(parsed.videos[1].id, "99999");
});

test("video list never stops early: it reads until has_more is false and deduplicates by id", async () => {
  const pages = [
    { videos: [video("2026-11-10T10:00:00Z")], cursor: 1, has_more: true },
    { videos: [video("2026-09-01T10:00:00Z")], cursor: 2, has_more: true },
    { videos: [video("2026-01-01T10:00:00Z")], cursor: 3, has_more: false },
  ];
  const ctx = makeContext((call, index) => apiOk(pages[index - 1]));
  const result = await ctx.api.fetchVideos("retro", { maxPages: 10 });
  assert.equal(result.pages, 3);
  assert.equal(result.hasMore, false);
  assert.equal(result.ordered, true);
  assert.equal(result.videos.length, 3);
  const dup = video("2026-11-10T10:00:00Z");
  const again = makeContext((call, index) => apiOk([{ videos: [dup, video("2026-11-09T10:00:00Z")], cursor: 1, has_more: true }, { videos: [dup, video("2026-11-08T10:00:00Z")], cursor: 2, has_more: false }][index - 1]));
  const deduped = await again.api.fetchVideos("retro", { maxPages: 10 });
  assert.equal(deduped.videos.length, 3);
  assert.equal(deduped.duplicates, 1);
  assert.equal(deduped.ordered, true);
  const empty = makeContext(() => apiOk({ videos: [], cursor: 9, has_more: true }));
  assert.equal((await empty.api.fetchVideos("retro", { maxPages: 2 })).pages, 2);
});

test("the code exchange sends the redirect uri, and the verifier only when PKCE is used, without retries", async () => {
  const { fetchImpl, calls } = makeFetch(() => tokenOk());
  const client = createClient({ secrets: [CLIENT_SECRET], fetchImpl });
  const config = { clientKey: CLIENT_KEY, clientSecret: CLIENT_SECRET, redirectUri: REDIRECT_URI };
  await exchangeAuthorizationCode(client, config, { code: "code*123" });
  assert.deepEqual(calls[0].form, {
    client_key: CLIENT_KEY,
    client_secret: CLIENT_SECRET,
    code: "code*123",
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
  });
  await exchangeAuthorizationCode(client, config, { code: "code-2", codeVerifier: "verifier-abcdefgh" });
  assert.equal(calls[1].form.code_verifier, "verifier-abcdefgh");
  await refreshAccessToken(client, config, REFRESH);
  assert.equal(calls[2].form.grant_type, "refresh_token");
  const failing = makeFetch(() => apiFail(429, "rate_limit_exceeded", "slow"));
  const failingClient = createClient({ secrets: [], fetchImpl: failing.fetchImpl, sleep: async () => {} });
  await assert.rejects(refreshAccessToken(failingClient, config, REFRESH), (error) => error.message === "rate limited");
  assert.equal(failing.calls.length, 1);
});
