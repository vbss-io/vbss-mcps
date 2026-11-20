import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient, InstagramApiError, isExpiredCredential } from "../src/client.js";
import { igFail, json, makeFetch, SEED } from "./helpers.js";

function make(route) {
  const { fetchImpl, calls } = makeFetch(route);
  const delays = [];
  const client = createClient({ fetchImpl, version: "v27.0", sleep: async (ms) => delays.push(ms) });
  return { client, calls, delays };
}

test("get sends a GET with versioned path, query and access_token", async () => {
  const { client, calls } = make(() => json({ ok: true }));
  assert.deepEqual(await client.get("/me", { token: SEED, query: { fields: "a,b", skip: undefined, none: null } }), { ok: true });
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url.host, "graph.instagram.com");
  assert.equal(calls[0].path, "/v27.0/me");
  assert.equal(calls[0].query.fields, "a,b");
  assert.equal(calls[0].query.access_token, SEED);
  assert.ok(!("skip" in calls[0].query));
});

test("unversioned paths skip the version segment", async () => {
  const { client, calls } = make(() => json({ ok: true }));
  await client.get("/refresh_access_token", { token: SEED, versioned: false });
  assert.equal(calls[0].path, "/refresh_access_token");
});

test("mutating methods and odd paths are refused before any network call", async () => {
  const { client, calls } = make(() => json({}));
  await assert.rejects(client.request("POST", "/me", { token: SEED }), /read-only/);
  await assert.rejects(client.request("DELETE", "/me", { token: SEED }), /not allowed/);
  await assert.rejects(client.get("/a/../b", { token: SEED }), /Path .* is not allowed/);
  await assert.rejects(client.get("/a/%2E%2E/b", { token: SEED }), /not allowed/);
  await assert.rejects(client.get("/a/%zz", { token: SEED }), /not allowed/);
  await assert.rejects(client.get("me", { token: SEED }), /not allowed/);
  assert.equal(calls.length, 0);
});

test("api errors carry status, code and never the token", async () => {
  const { client } = make(() => igFail(400, `bad request for access_token=${SEED} and ${SEED}`, { code: 100 }));
  await assert.rejects(client.get("/me", { token: SEED }), (error) => {
    assert.ok(error instanceof InstagramApiError);
    assert.equal(error.status, 400);
    assert.equal(error.code, 100);
    assert.equal(error.expiredToken, false);
    assert.equal(error.retryable, false);
    assert.ok(!error.message.includes(SEED));
    assert.match(error.message, /HTTP 400/);
    assert.match(error.message, /\(code 100\)/);
    return true;
  });
});

test("code 190 and 401 mark the credential as expired", async () => {
  const { client } = make((call, n) =>
    n === 1 ? igFail(400, "Error validating access token: Session has expired", { code: 190 }) : json({ error: { message: "nope" } }, { status: 401 })
  );
  await assert.rejects(client.get("/me", { token: SEED }), (error) => isExpiredCredential(error) && error.code === 190);
  await assert.rejects(client.get("/me", { token: SEED }), (error) => isExpiredCredential(error) && error.code === null);
  assert.equal(isExpiredCredential(new Error("x")), false);
  assert.equal(isExpiredCredential(undefined), false);
});

test("429, 5xx and rate limit codes are retried honoring Retry-After", async () => {
  const { client, calls, delays } = make((call, n) => {
    if (n === 1) return igFail(429, "slow down", { code: 4, headers: { "retry-after": "2" } });
    if (n === 2) return igFail(500, "oops", { code: 1 });
    return json({ ok: true });
  });
  assert.deepEqual(await client.get("/me", { token: SEED }), { ok: true });
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [2000, 10000]);
  const limited = make(() => igFail(400, "limit", { code: 613 }));
  await assert.rejects(limited.client.get("/me", { token: SEED }), (error) => error.retryable === true);
  assert.equal(limited.calls.length, 3);
});

test("network failures are redacted and not retried", async () => {
  const calls = [];
  const client = createClient({
    version: "v27.0",
    fetchImpl: async (url) => {
      calls.push(url);
      throw new Error(`connect failed for ${url}`);
    },
  });
  await assert.rejects(client.get("/me", { token: SEED }), (error) => {
    assert.match(error.message, /request failed/);
    assert.ok(!error.message.includes(SEED));
    return true;
  });
  assert.equal(calls.length, 1);
});

test("invalid json, empty body and read failures", async () => {
  await assert.rejects(make(() => new Response("<html>", { status: 200 })).client.get("/me", { token: SEED }), /not valid JSON/);
  await assert.rejects(make(() => new Response("", { status: 200 })).client.get("/me", { token: SEED }), /not valid JSON/);
  const failing = {
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => {
      throw new Error(`stream broke ${SEED}`);
    },
  };
  await assert.rejects(
    make(() => failing).client.get("/me", { token: SEED }),
    (error) => /failed to read response/.test(error.message) && !error.message.includes(SEED)
  );
  const plain = make(() => new Response("<html>", { status: 502, statusText: "Bad Gateway" }));
  await assert.rejects(plain.client.get("/me", { token: SEED }), /HTTP 502: Bad Gateway/);
});

test("scrub removes every token the client has seen", async () => {
  const { client } = make(() => json({}));
  await client.get("/me", { token: SEED });
  client.register("ANOTHER-TOKEN-VALUE");
  client.register(5);
  assert.equal(client.scrub(`a ${SEED} b ANOTHER-TOKEN-VALUE`), "a [REDACTED] b [REDACTED]");
});
