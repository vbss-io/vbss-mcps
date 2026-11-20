import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessCredential,
  exchangeAuthorizationCode,
  MAX_PAGE_SIZE,
  refreshAccessToken,
  tokenRecord,
  VIDEO_FIELDS,
} from "../src/tiktok.js";
import { createClient } from "../src/client.js";
import {
  ACCESS,
  apiFail,
  apiOk,
  CLIENT_KEY,
  CLIENT_SECRET,
  makeContext,
  makeFetch,
  NOW,
  REDIRECT_URI,
  REFRESH,
  ROTATED,
  STATE_PATH,
  stateOf,
  tokenFail,
  tokenOk,
  validState,
  video,
} from "./helpers.js";

const NOW_MS = NOW.getTime();

test("assessCredential classifies missing (unknown), valid, expiring and expired refresh tokens", () => {
  assert.deepEqual(assessCredential(null, null, NOW_MS), { state: "unknown", expiresAt: null });
  assert.deepEqual(assessCredential({}, null, NOW_MS), { state: "unknown", expiresAt: null });
  assert.deepEqual(assessCredential(null, "rft.seedseedseed", NOW_MS), { state: "valid", expiresAt: null });
  assert.equal(assessCredential({ refreshToken: REFRESH, refreshExpiresAt: "garbage" }, null, NOW_MS).state, "valid");
  assert.equal(assessCredential({ refreshToken: REFRESH, refreshExpiresAt: 5 }, null, NOW_MS).expiresAt, null);
  assert.equal(assessCredential({ refreshToken: REFRESH, refreshExpiresAt: "2026-11-18T11:59:59Z" }, null, NOW_MS).state, "expired");
  assert.equal(assessCredential({ refreshToken: REFRESH, refreshExpiresAt: "2026-11-18T12:00:00Z" }, null, NOW_MS).state, "expired");
  assert.equal(assessCredential({ refreshToken: REFRESH, refreshExpiresAt: "2026-12-17T12:00:00Z" }, null, NOW_MS).state, "expiring");
  assert.equal(assessCredential({ refreshToken: REFRESH, refreshExpiresAt: "2026-12-18T12:00:00Z" }, null, NOW_MS).state, "valid");
  assert.equal(assessCredential({ refreshToken: REFRESH, refreshExpiresAt: "2026-12-18T12:00:00Z" }, null, NOW_MS).expiresAt, "2026-12-18T12:00:00.000Z");
});

test("tokenRecord converts lifetimes with the clock, keeps the previous refresh token and demands an access token", () => {
  const record = tokenRecord(
    { access_token: ACCESS, expires_in: 3600, refresh_token: ROTATED, refresh_expires_in: 86400, scope: "a,b" },
    NOW_MS
  );
  assert.deepEqual(record, {
    accessToken: ACCESS,
    accessExpiresAt: "2026-11-18T13:00:00.000Z",
    refreshToken: ROTATED,
    refreshExpiresAt: "2026-11-19T12:00:00.000Z",
    scope: "a,b",
  });
  const kept = tokenRecord({ access_token: ACCESS }, NOW_MS, { refreshToken: REFRESH, refreshExpiresAt: "2027-01-01T00:00:00.000Z", scope: "old" });
  assert.equal(kept.refreshToken, REFRESH);
  assert.equal(kept.refreshExpiresAt, "2027-01-01T00:00:00.000Z");
  assert.equal(kept.scope, "old");
  assert.equal(kept.accessExpiresAt, "2026-11-18T14:00:00.000Z");
  const bare = tokenRecord({ access_token: ACCESS, refresh_token: "" }, NOW_MS);
  assert.deepEqual([bare.refreshToken, bare.refreshExpiresAt, bare.scope], [null, null, null]);
  assert.throws(() => tokenRecord({}, NOW_MS), /access token/);
  assert.throws(() => tokenRecord(null, NOW_MS), /access token/);
});

test("a still valid access token is reused, one inside the 10 minute margin is refreshed", async () => {
  const ctx = makeContext(() => tokenOk());
  assert.equal(await ctx.api.ensureAccessToken("retro"), ACCESS);
  assert.equal(ctx.calls.length, 0);

  ctx.clock.ms = Date.parse("2026-11-19T11:49:00Z");
  assert.equal(await ctx.api.ensureAccessToken("retro"), ACCESS);
  assert.equal(ctx.calls.length, 0);

  ctx.clock.ms = Date.parse("2026-11-19T11:50:00Z");
  await ctx.api.ensureAccessToken("retro");
  assert.equal(ctx.calls.length, 1);
});

test("an expired access token is refreshed and the rotated refresh token is persisted and used next", async () => {
  const issued = [];
  const ctx = makeContext(
    (call) => {
      issued.push(call.form.refresh_token);
      return tokenOk({ access_token: `act.fresh-${issued.length}-aaaaaaaa`, refresh_token: `rft.rotation-${issued.length}-bbbbbbbb` });
    },
    { state: validState({ retro: { accessToken: "act.old", accessExpiresAt: "2026-11-18T11:00:00.000Z", refreshToken: REFRESH, refreshExpiresAt: "2027-05-01T00:00:00.000Z", history: { "2026-11-17": { followers: 1, likes: 2, videos: 3 } } } }) }
  );
  const token = await ctx.api.ensureAccessToken("retro");
  assert.equal(token, "act.fresh-1-aaaaaaaa");
  const call = ctx.calls[0];
  assert.equal(call.method, "POST");
  assert.equal(call.path, "/v2/oauth/token/");
  assert.equal(call.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.deepEqual(call.form, { client_key: CLIENT_KEY, client_secret: CLIENT_SECRET, grant_type: "refresh_token", refresh_token: REFRESH });
  const saved = stateOf(ctx.fs).accounts.retro;
  assert.equal(saved.accessToken, "act.fresh-1-aaaaaaaa");
  assert.equal(saved.refreshToken, "rft.rotation-1-bbbbbbbb");
  assert.equal(saved.accessExpiresAt, "2026-11-19T12:00:00.000Z");
  assert.equal(saved.refreshExpiresAt, "2027-11-18T12:00:00.000Z");
  assert.deepEqual(saved.history["2026-11-17"], { followers: 1, likes: 2, videos: 3 });
  assert.equal(stateOf(ctx.fs).accounts.imag.refreshToken, REFRESH);

  ctx.clock.ms += 25 * 3600 * 1000;
  await ctx.api.ensureAccessToken("retro");
  assert.equal(issued[1], "rft.rotation-1-bbbbbbbb");
  assert.equal(stateOf(ctx.fs).accounts.retro.refreshToken, "rft.rotation-2-bbbbbbbb");
});

test("a seed refresh token bootstraps an account without state and is replaced by the persisted one", async () => {
  const accounts = [{ key: "retro", project: "proj-retro", seedRefreshToken: "rft.seedseedseedseed" }];
  const used = [];
  const ctx = makeContext((call) => {
    used.push(call.form.refresh_token);
    return tokenOk();
  }, { state: null, accounts });
  await ctx.api.ensureAccessToken("retro");
  assert.equal(used[0], "rft.seedseedseedseed");
  assert.equal(stateOf(ctx.fs).accounts.retro.refreshToken, ROTATED);
  await ctx.api.ensureAccessToken("retro", { rejected: ACCESS });
  assert.equal(used[1], ROTATED);
});

test("without any credential the error tells to run the auth helper", async () => {
  const ctx = makeContext(() => tokenOk(), { state: null });
  const error = await ctx.api.ensureAccessToken("retro").catch((caught) => caught);
  assert.equal(error.code, "credential_missing");
  assert.match(error.message, /node src\/auth\.js retro/);
  assert.equal(ctx.calls.length, 0);
  assert.throws(() => ctx.api.ensureAccessToken("ghost"), /not configured/);
});

test("a rejected refresh token surfaces invalid_grant, redacted, and leaves the state untouched", async () => {
  const ctx = makeContext(() => tokenFail(400, "invalid_grant", `Refresh token ${REFRESH} is invalid`), {
    state: validState({ retro: { refreshToken: REFRESH, refreshExpiresAt: "2027-05-01T00:00:00.000Z" } }),
  });
  const before = ctx.fs.files.get(STATE_PATH);
  const error = await ctx.api.ensureAccessToken("retro").catch((caught) => caught);
  assert.equal(error.code, "invalid_grant");
  assert.ok(!error.message.includes(REFRESH));
  assert.equal(ctx.fs.files.get(STATE_PATH), before);
});

test("parallel callers share one refresh so the rotating token is not spent twice", async () => {
  let refreshes = 0;
  const ctx = makeContext(
    async () => {
      refreshes += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return tokenOk();
    },
    { state: validState({ retro: { accessToken: "act.old", accessExpiresAt: "2026-11-18T11:00:00.000Z", refreshToken: REFRESH } }) }
  );
  const tokens = await Promise.all([ctx.api.ensureAccessToken("retro"), ctx.api.ensureAccessToken("retro"), ctx.api.ensureAccessToken("retro")]);
  assert.deepEqual(new Set(tokens), new Set([ACCESS]));
  assert.equal(refreshes, 1);
});

test("a failed refresh does not poison later calls on the same account", async () => {
  let attempt = 0;
  const ctx = makeContext(() => {
    attempt += 1;
    return attempt === 1 ? tokenFail(503, "temporarily_unavailable", "later") : tokenOk();
  }, { state: validState({ retro: { accessToken: "act.old", accessExpiresAt: "2026-11-18T11:00:00.000Z", refreshToken: REFRESH } }) });
  await assert.rejects(ctx.api.ensureAccessToken("retro"), /HTTP 503/);
  assert.equal(await ctx.api.ensureAccessToken("retro"), ACCESS);
});

test("user stats send the documented fields with a bearer token and null what is missing", async () => {
  const ctx = makeContext((call) => apiOk({ user: { follower_count: 7, likes_count: "x", display_name: "someone", bio_description: "bio" } }));
  const stats = await ctx.api.fetchUserStats("retro");
  assert.deepEqual(stats, { follower_count: 7, following_count: null, likes_count: null, video_count: null });
  const call = ctx.calls[0];
  assert.equal(call.method, "GET");
  assert.equal(call.query.fields, "follower_count,following_count,likes_count,video_count");
  assert.equal(call.headers.Authorization, `Bearer ${ACCESS}`);
  const empty = makeContext(() => apiOk({}));
  assert.equal((await empty.api.fetchUserStats("retro")).follower_count, null);
});

test("an access token rejected by the api is refreshed once and the call retried once", async () => {
  let userCalls = 0;
  const ctx = makeContext((call) => {
    if (call.path === "/v2/oauth/token/") return tokenOk({ access_token: "act.renewed-token-aaaa" });
    userCalls += 1;
    if (userCalls === 1) return apiFail(401, "access_token_invalid", "expired");
    return apiOk({ user: { follower_count: 1, following_count: 2, likes_count: 3, video_count: 4 } });
  });
  const stats = await ctx.api.fetchUserStats("retro");
  assert.equal(stats.video_count, 4);
  assert.equal(ctx.calls.filter((call) => call.path === "/v2/oauth/token/").length, 1);
  assert.equal(ctx.calls.at(-1).headers.Authorization, "Bearer act.renewed-token-aaaa");

  const stubborn = makeContext((call) => (call.path === "/v2/oauth/token/" ? tokenOk() : apiFail(401, "access_token_invalid", "expired")));
  await assert.rejects(stubborn.api.fetchUserStats("retro"), /HTTP 401/);
  assert.equal(stubborn.calls.length, 3);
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
      videos: [video("2026-11-10T10:00:00Z", { duration: "long", view_count: undefined }), { id: "", create_time: 5 }, { id: "x", create_time: 0 }, { id: 99, create_time: 1700000000 }, null, { id: "y" }],
      has_more: false,
    })
  );
  const parsed = await messy.api.fetchVideos("retro");
  assert.equal(parsed.skipped, 4);
  assert.equal(parsed.videos.length, 2);
  assert.equal(parsed.videos[0].duration, null);
  assert.equal(parsed.videos[0].view_count, null);
  assert.equal(parsed.videos[1].id, "99");
  const notArray = makeContext(() => apiOk({ videos: "nope", has_more: false }));
  assert.deepEqual((await notArray.api.fetchVideos("retro")).videos, []);
});

test("video list stops early once a page reaches before the requested bound", async () => {
  const pages = [
    { videos: [video("2026-11-10T10:00:00Z")], cursor: 1, has_more: true },
    { videos: [video("2026-09-01T10:00:00Z")], cursor: 2, has_more: true },
    { videos: [video("2026-01-01T10:00:00Z")], cursor: 3, has_more: false },
  ];
  const ctx = makeContext((call, index) => apiOk(pages[index - 1]));
  const result = await ctx.api.fetchVideos("retro", { maxPages: 10, stopBeforeMs: Date.parse("2026-10-01T00:00:00Z") });
  assert.equal(result.pages, 2);
  assert.equal(result.boundReached, true);
  assert.equal(result.hasMore, true);
  const empty = makeContext(() => apiOk({ videos: [], cursor: 9, has_more: true }));
  assert.equal((await empty.api.fetchVideos("retro", { maxPages: 2, stopBeforeMs: 1 })).pages, 2);
});

test("the code exchange sends the redirect uri, and the verifier only when PKCE is used", async () => {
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
});
