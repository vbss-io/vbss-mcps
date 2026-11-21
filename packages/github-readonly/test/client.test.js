import assert from "node:assert/strict";
import { test } from "node:test";
import { API_VERSION, BASE_URL, GithubApiError, createClient, isAuthError, parseExpiration } from "../src/client.js";
import { errorClass } from "../src/util.js";
import { TOKEN, githubFail, json, linkHeader, makeContext, makeFetch } from "./helpers.js";

test("sends the version header, bearer token and GET only", async () => {
  const ctx = makeContext(() => json({ ok: true }));
  await ctx.client.get("/repos/acme/web", { per_page: 5, skip: undefined, none: null });
  const call = ctx.calls[0];
  assert.equal(call.method, "GET");
  assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(call.headers["X-GitHub-Api-Version"], API_VERSION);
  assert.equal(call.headers.Accept, "application/vnd.github+json");
  assert.deepEqual(call.query, { per_page: "5" });
  assert.equal(call.url.origin, BASE_URL);
});

test("any non GET method throws without a request", async () => {
  const ctx = makeContext(() => json({}));
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    await assert.rejects(ctx.client.request(method, "/repos/acme/web"), /read-only/);
  }
  assert.equal(ctx.calls.length, 0);
});

test("refuses dot segments and foreign pagination hosts", async () => {
  const ctx = makeContext(() => json({}));
  await assert.rejects(ctx.client.get("/repos/acme/%2e%2e/x"), (error) => errorClass(error) === "refused url");
  await assert.rejects(ctx.client.get("https://evil.example.test/x"), (error) => errorClass(error) === "refused url");
  await assert.rejects(ctx.client.request("POST", "/x"), (error) => errorClass(error) === "refused url");
  await assert.rejects(ctx.client.get("/repos/acme/../x"), /relative segments/);
  await assert.rejects(ctx.client.get("/repos/%E0%A4%A"), /relative segments/);
  await assert.rejects(ctx.client.get("https://evil.example.test/repos/acme/web"), /outside the GitHub API host/);
  assert.equal(ctx.calls.length, 0);
});

test("follows full next URLs on the API host and exposes the next link", async () => {
  const ctx = makeContext((call) => {
    if (call.query.page === "2") return json([2]);
    return json([1], { headers: linkHeader("https://api.github.com/repos/acme/web/commits?per_page=100&page=2") });
  });
  const first = await ctx.client.get("/repos/acme/web/commits", { per_page: 100 });
  assert.equal(first.next, "https://api.github.com/repos/acme/web/commits?per_page=100&page=2");
  const second = await ctx.client.get(first.next);
  assert.equal(second.next, null);
  assert.equal(ctx.calls[1].path, "/repos/acme/web/commits");
  assert.equal(ctx.calls[1].query.page, "2");
});

test("errors carry status only and never remote text or the token", async () => {
  const ctx = makeContext(() => githubFail(404, `Not Found ${TOKEN}`));
  await assert.rejects(ctx.client.get("/repos/acme/web"), (error) => {
    assert.ok(error instanceof GithubApiError);
    assert.equal(error.status, 404);
    assert.ok(!error.message.includes(TOKEN));
    assert.ok(!error.message.includes("Not Found"));
    return true;
  });
  assert.equal(ctx.calls.length, 1);
});

test("401 is an auth error, plain 403 is permission denied and not retried", async () => {
  const unauthorized = makeContext(() => githubFail(401, "Bad credentials"));
  await assert.rejects(unauthorized.client.get("/user"), (error) => isAuthError(error));
  const denied = makeContext(() => githubFail(403, "Resource not accessible by personal access token"));
  await assert.rejects(denied.client.get("/repos/acme/web"), (error) => error.status === 403 && error.rateLimited === false);
  assert.equal(denied.calls.length, 1);
  assert.equal(isAuthError(null), false);
});

test("secondary rate limit with Retry-After waits and retries", async () => {
  const ctx = makeContext((_call, index) => (index === 1 ? githubFail(403, "You have exceeded a secondary rate limit", { "retry-after": "12" }) : json({ ok: 1 })));
  const result = await ctx.client.get("/repos/acme/web");
  assert.deepEqual(result.data, { ok: 1 });
  assert.deepEqual(ctx.delays, [12000]);
});

test("429 without headers waits the one minute default", async () => {
  const ctx = makeContext((_call, index) => (index === 1 ? githubFail(429, "slow down") : json({ ok: 1 })));
  await ctx.client.get("/repos/acme/web");
  assert.deepEqual(ctx.delays, [60000]);
});

test("403 with a rate limit message and no headers waits one minute", async () => {
  const ctx = makeContext((_call, index) => (index === 1 ? githubFail(403, "You have exceeded a secondary rate limit.") : json({ ok: 1 })));
  await ctx.client.get("/repos/acme/web");
  assert.deepEqual(ctx.delays, [60000]);
});

test("403 with a non JSON body is permission denied", async () => {
  const ctx = makeContext(() => new Response("forbidden", { status: 403 }));
  await assert.rejects(ctx.client.get("/repos/acme/web"), (error) => error.status === 403 && error.rateLimited === false);
});

test("primary limit exhausted waits until reset when it is close", async () => {
  const nowMs = Date.parse("2026-11-18T12:00:00Z");
  const reset = String(Math.floor(nowMs / 1000) + 30);
  const ctx = makeContext(
    (_call, index) => (index === 1 ? githubFail(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }) : json({ ok: 1 })),
    { now: () => nowMs }
  );
  await ctx.client.get("/repos/acme/web");
  assert.deepEqual(ctx.delays, [31000]);
});

test("primary limit with a far reset gives up without sleeping", async () => {
  const nowMs = Date.parse("2026-11-18T12:00:00Z");
  const reset = String(Math.floor(nowMs / 1000) + 3000);
  const ctx = makeContext(() => githubFail(403, "API rate limit exceeded", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }), { now: () => nowMs });
  await assert.rejects(ctx.client.get("/repos/acme/web"), (error) => error.rateLimited === true && error.retryAfterMs > 60000);
  assert.deepEqual(ctx.delays, []);
  assert.equal(ctx.calls.length, 1);
});

test("a success that drains the primary limit delays the next request", async () => {
  const nowMs = Date.parse("2026-11-18T12:00:00Z");
  const reset = String(Math.floor(nowMs / 1000) + 10);
  const ctx = makeContext(() => json({ ok: 1 }, { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset, "x-ratelimit-limit": "5000" } }), { now: () => nowMs });
  await ctx.client.get("/a");
  await ctx.client.get("/b");
  assert.deepEqual(ctx.delays, [11000]);
  assert.deepEqual(ctx.client.rateLimit(), { remaining: 0, limit: 5000, reset: Number(reset) });
});

test("a drained primary limit with a far reset refuses the next request", async () => {
  const nowMs = Date.parse("2026-11-18T12:00:00Z");
  const reset = String(Math.floor(nowMs / 1000) + 3000);
  const ctx = makeContext(() => json({ ok: 1 }, { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset } }), { now: () => nowMs });
  await ctx.client.get("/a");
  await assert.rejects(ctx.client.get("/b"), (error) => error.rateLimited === true);
  assert.equal(ctx.calls.length, 1);
});

test("5xx is retried with backoff then reported", async () => {
  const ctx = makeContext(() => githubFail(502, "bad gateway"));
  await assert.rejects(ctx.client.get("/x"), (error) => error.status === 502);
  assert.deepEqual(ctx.delays, [1000, 2000]);
  assert.equal(ctx.calls.length, 3);
});

test("network failures are redacted and have no status", async () => {
  const fetchImpl = async () => {
    throw new Error(`connect ECONNRESET with ${TOKEN}`);
  };
  const client = createClient({ token: TOKEN, fetchImpl, sleep: async () => {} });
  await assert.rejects(client.get("/x"), (error) => error.status === null && !error.message.includes(TOKEN) && /request failed/.test(error.message));
});

test("invalid or empty JSON on success is a shape error", async () => {
  const bad = makeContext(() => new Response("<html>", { status: 200 }));
  await assert.rejects(bad.client.get("/x"), (error) => error.kind === "shape");
  const empty = makeContext(() => new Response("", { status: 200 }));
  await assert.rejects(empty.client.get("/x"), (error) => error.kind === "shape");
});

test("a body read failure is reported with the status", async () => {
  const response = { ok: true, status: 200, headers: new Headers(), text: async () => { throw new Error("stream broke"); } };
  const client = createClient({ token: TOKEN, fetchImpl: async () => response, sleep: async () => {} });
  await assert.rejects(client.get("/x"), (error) => error.status === 200 && /failed to read response/.test(error.message));
});

test("records the token expiration header and rate limit snapshot", async () => {
  const ctx = makeContext(() => json({}, { headers: { "github-authentication-token-expiration": "2026-12-01 00:00:00 UTC", "x-ratelimit-remaining": "4999" } }));
  assert.equal(ctx.client.tokenExpiresAt(), null);
  assert.equal(ctx.client.rateLimit(), null);
  await ctx.client.get("/user");
  assert.equal(ctx.client.tokenExpiresAt(), "2026-12-01T00:00:00.000Z");
  assert.deepEqual(ctx.client.rateLimit(), { remaining: 4999, limit: null, reset: null });
  const junk = makeContext(() => json({}, { headers: { "github-authentication-token-expiration": "whenever" } }));
  await junk.client.get("/user");
  assert.equal(junk.client.tokenExpiresAt(), null);
});

test("default options build a working client", async () => {
  const { fetchImpl } = makeFetch(() => json({ ok: 1 }));
  const client = createClient({ token: TOKEN, fetchImpl });
  assert.deepEqual((await client.get("/x")).data, { ok: 1 });
  assert.deepEqual(client.secrets, [TOKEN]);
});

test("token expiration parses UTC text, numeric offsets and ISO", () => {
  assert.equal(parseExpiration("2026-12-01 00:00:00 UTC"), "2026-12-01T00:00:00.000Z");
  assert.equal(parseExpiration("2026-12-01 00:00:00 +0000"), "2026-12-01T00:00:00.000Z");
  assert.equal(parseExpiration("2026-12-01 00:00:00 -0300"), "2026-12-01T03:00:00.000Z");
  assert.equal(parseExpiration("2026-12-01 10:30:00 +05:30"), "2026-12-01T05:00:00.000Z");
  assert.equal(parseExpiration("2026-12-01T00:00:00Z"), "2026-12-01T00:00:00.000Z");
  assert.equal(parseExpiration("2026-12-01T00:00:00.500-03:00"), "2026-12-01T03:00:00.000Z");
  assert.equal(parseExpiration("2026-12-01 00:00:00"), "2026-12-01T00:00:00.000Z");
  assert.equal(parseExpiration("  2026-12-01 00:00:00 GMT "), "2026-12-01T00:00:00.000Z");
  assert.equal(parseExpiration("2026-13-45 00:00:00 UTC"), null);
  assert.equal(parseExpiration("tomorrow"), null);
  assert.equal(parseExpiration(""), null);
  assert.equal(parseExpiration(null), null);
});

test("after the first refusal the limiter fails fast with one bounded wait per run", async () => {
  const ctx = makeContext(() => githubFail(403, "You have exceeded a secondary rate limit."));
  await assert.rejects(ctx.client.get("/a"), (error) => error.rateLimited === true);
  assert.deepEqual(ctx.delays, [60000]);
  assert.equal(ctx.calls.length, 2);
  for (let index = 0; index < 20; index++) {
    await assert.rejects(ctx.client.get(`/b${index}`), (error) => errorClass(error) === "rate limited" && error.blocked === true);
  }
  assert.equal(ctx.calls.length, 2);
  assert.deepEqual(ctx.delays, [60000]);
  assert.equal(ctx.client.wasRateLimited(), true);
});

test("a new run may spend one more bounded wait once the block has expired", async () => {
  let nowMs = Date.parse("2026-11-18T12:00:00Z");
  let refuse = true;
  const ctx = makeContext(() => (refuse ? githubFail(429, "slow", { "retry-after": "30" }) : json({ ok: 1 })), { now: () => nowMs });
  await assert.rejects(ctx.client.get("/a"));
  assert.deepEqual(ctx.delays, [30000]);
  nowMs += 31000;
  refuse = false;
  ctx.client.startRun();
  assert.deepEqual((await ctx.client.get("/b")).data, { ok: 1 });
  assert.equal(ctx.client.wasRateLimited(), false);
});

test("a block longer than one bounded wait fails fast without sleeping", async () => {
  const nowMs = Date.parse("2026-11-18T12:00:00Z");
  const ctx = makeContext(() => githubFail(429, "slow", { "retry-after": "600" }), { now: () => nowMs });
  await assert.rejects(ctx.client.get("/a"));
  await assert.rejects(ctx.client.get("/b"), (error) => error.blocked === true && error.retryAfterMs === 600000);
  assert.deepEqual(ctx.delays, []);
  assert.equal(ctx.calls.length, 1);
});
