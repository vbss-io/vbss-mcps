import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient, isExpiredCredential, isScopeError, TiktokApiError } from "../src/client.js";
import { apiFail, apiOk, json, makeFetch, tokenFail } from "./helpers.js";

function build(route, secrets = ["client-secret-xyz"]) {
  const { fetchImpl, calls } = makeFetch(route);
  const delays = [];
  const client = createClient({ secrets, fetchImpl, sleep: async (ms) => delays.push(ms) });
  return { client, calls, delays };
}

test("only the documented read-only calls are allowed", async () => {
  const { client, calls } = build(() => apiOk({}));
  await assert.rejects(client.request("POST", "/v2/post/publish/init/", { json: {} }), /not allowed/);
  await assert.rejects(client.request("DELETE", "/v2/video/list/"), /not allowed/);
  await assert.rejects(client.request("GET", "/v2/video/list/"), /not allowed/);
  await assert.rejects(client.request("GET", "/v2/user/info/../x"), /not allowed/);
  assert.equal(calls.length, 0);
  await client.request("GET", "/v2/user/info/", { query: { fields: "a,b", skip: undefined, none: null } });
  assert.equal(calls[0].query.fields, "a,b");
  assert.equal(calls[0].query.skip, undefined);
  assert.equal(calls[0].headers.Accept, "application/json");
});

test("form and json bodies are encoded with the right content type", async () => {
  const { client, calls } = build(() => apiOk({}));
  await client.request("POST", "/v2/oauth/token/", { form: { a: "1", b: "x y" } });
  assert.equal(calls[0].body, "a=1&b=x+y");
  assert.equal(calls[0].form.b, "x y");
  await client.request("POST", "/v2/video/list/", { json: { max_count: 20 } });
  assert.deepEqual(calls[1].json, { max_count: 20 });
});

test("429 and 5xx are retried honoring Retry-After, token calls only retry 429", async () => {
  let attempts = 0;
  const { client, delays } = build(() => {
    attempts += 1;
    if (attempts === 1) return apiFail(429, "rate_limit_exceeded", "slow down", { "retry-after": "2" });
    if (attempts === 2) return apiFail(503, "server_error", "down");
    return apiOk({ ok: true });
  });
  const result = await client.request("GET", "/v2/user/info/");
  assert.equal(result.data.ok, true);
  assert.deepEqual(delays, [2000, 4000]);

  let tokenAttempts = 0;
  const token = build(() => {
    tokenAttempts += 1;
    return tokenFail(500, "server_error", "boom");
  });
  await assert.rejects(token.client.request("POST", "/v2/oauth/token/", { form: {}, retryServerErrors: false }), /HTTP 500/);
  assert.equal(tokenAttempts, 1);

  let limited = 0;
  const throttled = build(() => {
    limited += 1;
    return apiFail(429, "rate_limit_exceeded", "slow");
  });
  await assert.rejects(throttled.client.request("POST", "/v2/oauth/token/", { form: {}, retryServerErrors: false }), /HTTP 429/);
  assert.equal(limited, 3);
});

test("errors carry status and code and never include secrets", async () => {
  const secret = "client-secret-xyz";
  const { client } = build(() => tokenFail(400, "invalid_grant", `bad ${secret} rft.refreshrefresh client_secret=${secret}`));
  let error;
  try {
    await client.request("POST", "/v2/oauth/token/", { form: {}, secrets: ["extra-secret-abc"] });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof TiktokApiError);
  assert.equal(error.status, 400);
  assert.equal(error.code, "invalid_grant");
  assert.ok(!error.message.includes(secret));
  assert.ok(!error.message.includes("rft.refreshrefresh"));
  assert.equal(isExpiredCredential(error), true);
});

test("an api error code inside a 200 response is an error and ok is not", async () => {
  const { client } = build(() => json({ error: { code: "scope_not_authorized", message: "no scope" } }));
  const error = await client.request("GET", "/v2/user/info/").catch((caught) => caught);
  assert.equal(error.code, "scope_not_authorized");
  assert.equal(isScopeError(error), true);
  assert.equal(isExpiredCredential(error), false);
  assert.equal(isExpiredCredential({ status: 401 }), true);
  assert.equal(isExpiredCredential(undefined), false);
});

test("error details fall back to the status text when the body has none", async () => {
  const empty = build(() => new Response("", { status: 502, statusText: "Bad Gateway" }));
  await assert.rejects(empty.client.request("GET", "/v2/user/info/"), /HTTP 502: Bad Gateway/);
  const bare = build(() => new Response("not json", { status: 400, statusText: "" }));
  await assert.rejects(bare.client.request("GET", "/v2/user/info/"), /HTTP 400: request failed/);
});

test("invalid json, network errors and unreadable bodies are reported safely", async () => {
  const invalid = build(() => new Response("not json", { status: 200 }));
  await assert.rejects(invalid.client.request("GET", "/v2/user/info/"), /not valid JSON/);
  const empty = build(() => new Response("", { status: 200 }));
  await assert.rejects(empty.client.request("GET", "/v2/user/info/"), /not valid JSON/);
  const network = build(() => {
    throw new Error("connect failed client-secret-xyz");
  });
  const error = await network.client.request("GET", "/v2/user/info/").catch((caught) => caught);
  assert.match(error.message, /request failed/);
  assert.ok(!error.message.includes("client-secret-xyz"));
  const broken = build(() => ({ ok: true, status: 200, text: async () => { throw new Error("stream died"); } }));
  await assert.rejects(broken.client.request("GET", "/v2/user/info/"), /failed to read response: stream died/);
});
