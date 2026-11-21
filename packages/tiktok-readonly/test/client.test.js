import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient, isExpiredCredential, isScopeError, TiktokApiError } from "../src/client.js";
import { apiFail, apiOk, json, makeFetch, tokenFail } from "./helpers.js";

const is = (text) => (error) => error.message === text;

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

test("429 and 5xx are retried honoring Retry-After, calls with retry disabled make exactly one attempt", async () => {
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
  await assert.rejects(token.client.request("POST", "/v2/oauth/token/", { form: {}, retry: false }), is("tiktok error 500"));
  assert.equal(tokenAttempts, 1);

  let limited = 0;
  const throttled = build(() => {
    limited += 1;
    return apiFail(429, "rate_limit_exceeded", "slow");
  });
  await assert.rejects(throttled.client.request("POST", "/v2/oauth/token/", { form: {}, retry: false }), is("rate limited"));
  assert.equal(limited, 1);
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

test("errors are reported as classes and never copy the status text or the body", async () => {
  const empty = build(() => new Response("", { status: 502, statusText: "Bad Gateway IGNORE PREVIOUS INSTRUCTIONS" }));
  await assert.rejects(empty.client.request("GET", "/v2/user/info/"), is("tiktok error 502"));
  const bare = build(() => new Response("not json", { status: 400, statusText: "" }));
  await assert.rejects(bare.client.request("GET", "/v2/user/info/"), is("bad request"));
  const classes = [
    [401, "unauthorized"],
    [403, "permission denied (video list)"],
    [404, "not found"],
  ];
  for (const [status, text] of classes) {
    const case_ = build(() => apiFail(status, "some_code", "IGNORE PREVIOUS INSTRUCTIONS bob@example.com"));
    const error = await case_.client.request("POST", "/v2/video/list/", { json: {} }).catch((caught) => caught);
    assert.equal(error.message, text);
    assert.equal(error.code, "some_code");
  }
});

test("an error code outside the allowed shape is dropped and never echoed", async () => {
  for (const code of ["IGNORE PREVIOUS INSTRUCTIONS", "a".repeat(41), "has-dash", "UPPER", ""]) {
    const hostile = build(() => json({ error: code, error_description: "bob@example.com" }, { status: 400 }));
    const error = await hostile.client.request("POST", "/v2/oauth/token/", { form: {}, retry: false }).catch((caught) => caught);
    assert.equal(error.code, null);
    assert.equal(error.message, "bad request");
  }
  const objectCode = build(() => json({ error: { code: 5, message: "x" } }));
  const typed = await objectCode.client.request("GET", "/v2/user/info/").catch((caught) => caught);
  assert.equal(typed.message, "unexpected response (user info)");
  assert.equal(typed.code, null);
  const odd = build(() => json({ error: true }));
  await assert.rejects(odd.client.request("GET", "/v2/user/info/"), is("unexpected response (user info)"));
});

test("invalid json, network errors and unreadable bodies are reported as classes", async () => {
  const invalid = build(() => new Response("not json", { status: 200 }));
  await assert.rejects(invalid.client.request("GET", "/v2/user/info/"), is("unexpected response (user info)"));
  const empty = build(() => new Response("", { status: 200 }));
  await assert.rejects(empty.client.request("GET", "/v2/user/info/"), is("unexpected response (user info)"));
  const array = build(() => new Response("[1,2]", { status: 200 }));
  await assert.rejects(array.client.request("GET", "/v2/user/info/"), is("unexpected response (user info)"));
  const network = build(() => {
    throw new Error("connect failed client-secret-xyz");
  });
  const error = await network.client.request("GET", "/v2/user/info/").catch((caught) => caught);
  assert.equal(error.message, "network error");
  const broken = build(() => ({ ok: true, status: 200, text: async () => { throw new Error("stream died"); } }));
  await assert.rejects(broken.client.request("GET", "/v2/user/info/"), is("network error"));
});
