import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchWithRetry, GoogleApiError, parseJsonSafe, parseRetryAfter, defaultSleep, createGoogleClient } from "../src/http.js";
import { createEnv, jsonResponse, TEST_KEYS, TEST_TOKEN } from "./helpers.js";

const URL_API = "https://www.googleapis.com/webmasters/v3/sites/x/searchAnalytics/query";
const URL_SITE = "https://www.googleapis.com/webmasters/v3/sites/x";

test("parseRetryAfter handles seconds, dates and garbage", () => {
  assert.equal(parseRetryAfter("7", 0), 7000);
  assert.equal(parseRetryAfter("1.5", 0), 1500);
  assert.equal(parseRetryAfter("Wed, 18 Nov 2026 12:00:10 GMT", Date.parse("2026-11-18T12:00:00Z")), 10000);
  assert.equal(parseRetryAfter("Wed, 18 Nov 2026 11:00:00 GMT", Date.parse("2026-11-18T12:00:00Z")), 0);
  assert.equal(parseRetryAfter("soon", 0), null);
  assert.equal(parseRetryAfter(null, 0), null);
  assert.equal(parseRetryAfter(undefined, 0), null);
  assert.equal(parseRetryAfter("", 0), null);
});

test("parseJsonSafe tolerates empty and invalid bodies", () => {
  assert.equal(parseJsonSafe(""), null);
  assert.equal(parseJsonSafe("{"), null);
  assert.deepEqual(parseJsonSafe('{"a":1}'), { a: 1 });
});

test("defaultSleep resolves", async () => {
  await defaultSleep(1);
});

test("fetchWithRetry backs off exponentially on 5xx and returns the last response after the cap", async () => {
  const sleeps = [];
  let calls = 0;
  const response = await fetchWithRetry(
    async () => {
      calls += 1;
      return jsonResponse(500, { error: "x" });
    },
    "https://x.test",
    {},
    { sleep: async (ms) => sleeps.push(ms), retries: 3 }
  );
  assert.equal(response.status, 500);
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [1000, 2000, 4000]);
});

test("fetchWithRetry honours Retry-After and caps it at one minute", async () => {
  const sleeps = [];
  const statuses = [429, 429, 200];
  const headers = [{ "retry-after": "3" }, { "retry-after": "600" }, {}];
  let index = 0;
  const response = await fetchWithRetry(
    async () => {
      const current = index++;
      return jsonResponse(statuses[current], {}, headers[current]);
    },
    "https://x.test",
    {},
    { sleep: async (ms) => sleeps.push(ms) }
  );
  assert.equal(response.status, 200);
  assert.deepEqual(sleeps, [3000, 60000]);
});

test("fetchWithRetry does not retry client errors", async () => {
  let calls = 0;
  const response = await fetchWithRetry(
    async () => {
      calls += 1;
      return jsonResponse(404, {});
    },
    "https://x.test",
    {},
    { sleep: async () => {} }
  );
  assert.equal(response.status, 404);
  assert.equal(calls, 1);
});

test("fetchWithRetry works with a response lacking headers and body", async () => {
  const sleeps = [];
  let calls = 0;
  const response = await fetchWithRetry(
    async () => {
      calls += 1;
      return calls === 1 ? { status: 503 } : { status: 200 };
    },
    "https://x.test",
    {},
    { sleep: async (ms) => sleeps.push(ms) }
  );
  assert.equal(response.status, 200);
  assert.deepEqual(sleeps, [1000]);
});

test("the client sends the bearer token and a JSON body", async () => {
  const env = createEnv({ api: async () => ({ ok: true }) });
  const result = await env.client.request("POST", URL_API, { a: 1 });
  assert.deepEqual(result, { ok: true });
  const call = env.apiCalls[0];
  assert.equal(call.method, "POST");
  assert.equal(call.headers.authorization, `Bearer ${TEST_TOKEN}`);
  assert.equal(call.headers["content-type"], "application/json");
  assert.deepEqual(call.body, { a: 1 });
});

test("the client omits the body and content type for GET and tolerates an empty answer", async () => {
  const env = createEnv({ api: async () => new Response("", { status: 200 }) });
  const result = await env.client.request("GET", URL_SITE);
  assert.deepEqual(result, {});
  assert.equal(env.apiCalls[0].headers["content-type"], undefined);
  assert.equal(env.apiCalls[0].body, undefined);
});

test("the client retries 429 with Retry-After and then succeeds", async () => {
  const env = createEnv({
    api: async (_call, n) => (n < 3 ? jsonResponse(429, { error: { status: "RESOURCE_EXHAUSTED" } }, { "retry-after": "4" }) : { ok: n }),
  });
  assert.deepEqual(await env.client.request("POST", URL_API, {}), { ok: 3 });
  assert.deepEqual(env.sleeps, [4000, 4000]);
});

test("the client refreshes the token once after a 401", async () => {
  const env = createEnv({
    token: async (n) => ({ access_token: `ya29.token-number-${n}`, expires_in: 3600 }),
    api: async (call) => (call.headers.authorization.endsWith("number-1") ? jsonResponse(401, { error: { message: "expired" } }) : { ok: true }),
  });
  assert.deepEqual(await env.client.request("POST", URL_API, {}), { ok: true });
  assert.equal(env.tokenCalls.length, 2);
  assert.equal(env.apiCalls.length, 2);
});

test("a persistent 401 fails after one refresh", async () => {
  const env = createEnv({ api: async () => jsonResponse(401, { error: { status: "UNAUTHENTICATED", message: "no" } }) });
  await assert.rejects(env.client.request("POST", URL_API, {}), (error) => {
    assert.ok(error instanceof GoogleApiError);
    assert.equal(error.status, 401);
    assert.equal(error.code, "UNAUTHENTICATED");
    return true;
  });
  assert.equal(env.apiCalls.length, 2);
});

test("API errors carry status and code and never the Google free text", async () => {
  const env = createEnv({
    api: async () =>
      jsonResponse(403, {
        error: {
          status: "PERMISSION_DENIED",
          message: `User not allowed. Bearer ${TEST_TOKEN} ${TEST_KEYS.privateKey}`,
        },
      }),
  });
  await assert.rejects(env.client.request("POST", URL_API, {}), (error) => {
    assert.equal(error.status, 403);
    assert.equal(error.code, "PERMISSION_DENIED");
    assert.equal(error.message, "Google API HTTP 403 PERMISSION_DENIED");
    assert.ok(!error.message.includes("User not allowed"));
    assert.ok(!error.message.includes(TEST_TOKEN));
    assert.ok(!error.message.includes("PRIVATE KEY"));
    return true;
  });
});

test("non JSON error bodies are never echoed and an invalid status code is dropped", async () => {
  const long = "x".repeat(1000);
  const env = createEnv({ api: async () => new Response(long, { status: 400 }) });
  await assert.rejects(env.client.request("GET", URL_SITE), (error) => {
    assert.equal(error.message, "Google API HTTP 400");
    assert.equal(error.code, null);
    return true;
  });
  const odd = createEnv({ api: async () => jsonResponse(400, { error: { status: "jane@example.test says hi", message: "x" } }) });
  await assert.rejects(odd.client.request("GET", URL_SITE), (error) => error.message === "Google API HTTP 400 other" && error.code === "other");
  const known = createEnv({ api: async () => jsonResponse(429, { error: { status: "RESOURCE_EXHAUSTED", message: "x" } }) });
  await assert.rejects(known.client.request("GET", URL_SITE), (error) => error.message === "Google API HTTP 429 RESOURCE_EXHAUSTED" && error.code === "RESOURCE_EXHAUSTED");
  const absent = createEnv({ api: async () => jsonResponse(400, { error: { status: 7 } }) });
  await assert.rejects(absent.client.request("GET", URL_SITE), (error) => error.message === "Google API HTTP 400" && error.code === null);
});

test("a thrown fetch error is wrapped without leaking secrets", async () => {
  const env = createEnv();
  const client = createGoogleClient({
    auth: env.auth,
    fetchImpl: async (url, init) => {
      if (url.includes("oauth2")) return env.fetchImpl(url, init);
      throw new Error(`ECONNRESET with Bearer ${TEST_TOKEN}`);
    },
    sleep: async () => {},
  });
  await assert.rejects(client.request("GET", URL_SITE), (error) => {
    assert.equal(error.message, "Google API network error");
    assert.ok(!error.message.includes(TEST_TOKEN));
    return true;
  });
});
