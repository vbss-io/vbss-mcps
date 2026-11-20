import assert from "node:assert/strict";
import test from "node:test";
import {
  buildQuery,
  createClient,
  isAuthError,
  isExpiredCredential,
  isPermissionError,
  StripeApiError,
} from "../src/client.js";
import { API_KEY, json, makeFetch, stripeFail } from "./helpers.js";

function clientFor(route, extra = {}) {
  const { fetchImpl, calls } = makeFetch(route);
  const delays = [];
  const client = createClient({ apiKey: API_KEY, apiVersion: "2025-02-24.acacia", fetchImpl, sleep: async (ms) => delays.push(ms), ...extra });
  return { client, calls, delays };
}

test("sends GET with bearer auth, version pin and Stripe style query", async () => {
  const { client, calls } = clientFor(() => json({ ok: true }));
  await client.get("/v1/balance_transactions", {
    limit: 100,
    starting_after: null,
    type: undefined,
    created: { gte: 10, lt: 20 },
    expand: ["data.source", "data.source.x"],
  });
  const [call] = calls;
  assert.equal(call.method, "GET");
  assert.equal(call.headers.Authorization, `Bearer ${API_KEY}`);
  assert.equal(call.headers["Stripe-Version"], "2025-02-24.acacia");
  assert.deepEqual(call.params.getAll("expand[]"), ["data.source", "data.source.x"]);
  assert.equal(call.params.get("created[gte]"), "10");
  assert.equal(call.params.get("created[lt]"), "20");
  assert.equal(call.params.get("limit"), "100");
  assert.equal(call.params.has("starting_after"), false);
  assert.equal(call.params.has("type"), false);
  assert.equal(buildQuery(undefined).toString(), "");
});

test("refuses mutating methods and unsafe paths before any request", async () => {
  const { client, calls } = clientFor(() => json({}));
  await assert.rejects(client.request("POST", "/v1/charges"), /read-only/);
  await assert.rejects(client.request("DELETE", "/v1/customers/cus_1"), /read-only/);
  await assert.rejects(client.get("/v2/anything"), /not allowed/);
  await assert.rejects(client.get("/v1/charges/../customers"), /not allowed/);
  await assert.rejects(client.get("/v1/charges/%2e%2e"), /not allowed/);
  await assert.rejects(client.get("/v1/charges/%E0%A4%A"), /not allowed/);
  assert.equal(calls.length, 0);
});

test("turns API errors into redacted StripeApiError with code and type", async () => {
  const message = `The provided key '${API_KEY}' on acct_1Private does not have the required permissions. Bearer ${API_KEY}`;
  const { client } = clientFor(() => stripeFail(403, message, { code: "forbidden" }));
  await assert.rejects(client.get("/v1/charges"), (error) => {
    assert.ok(error instanceof StripeApiError);
    assert.equal(error.status, 403);
    assert.equal(error.code, "forbidden");
    assert.equal(error.type, "invalid_request_error");
    assert.ok(!error.message.includes(API_KEY));
    assert.ok(!error.message.includes("acct_1Private"));
    assert.equal(isPermissionError(error), true);
    assert.equal(isAuthError(error), false);
    return true;
  });
});

test("detects expired credentials", async () => {
  const { client } = clientFor(() => stripeFail(401, "Expired API Key provided", { code: "api_key_expired" }));
  await assert.rejects(client.get("/v1/balance"), (error) => {
    assert.equal(isAuthError(error), true);
    assert.equal(isExpiredCredential(error), true);
    return true;
  });
  assert.equal(isExpiredCredential(new StripeApiError("HTTP 401: expired key", { status: 401 })), true);
  assert.equal(isExpiredCredential(new StripeApiError("HTTP 401: invalid", { status: 401 })), false);
  assert.equal(isExpiredCredential(new StripeApiError("x", { status: 403, code: "api_key_expired" })), true);
});

test("retries 429 honoring Retry-After and 5xx with backoff", async () => {
  let count = 0;
  const { client, delays, calls } = clientFor(() => {
    count += 1;
    if (count === 1) return stripeFail(429, "slow down", { code: "rate_limit", headers: { "retry-after": "4" } });
    if (count === 2) return stripeFail(502, "bad gateway");
    return json({ ok: true });
  });
  assert.deepEqual(await client.get("/v1/balance"), { ok: true });
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [4000, 2000]);
});

test("does not retry client errors and handles bad payloads", async () => {
  const notJson = clientFor(() => new Response("<html>", { status: 200 }));
  await assert.rejects(notJson.client.get("/v1/balance"), /not valid JSON/);
  const empty = clientFor(() => new Response("", { status: 200 }));
  await assert.rejects(empty.client.get("/v1/balance"), /not valid JSON/);
  const failedNoBody = clientFor(() => new Response("", { status: 400, statusText: "Bad Request" }));
  await assert.rejects(failedNoBody.client.get("/v1/balance"), /HTTP 400: Bad Request/);
  const failedBlank = clientFor(() => new Response("", { status: 400 }));
  await assert.rejects(failedBlank.client.get("/v1/balance"), /HTTP 400: request failed/);
  assert.equal(failedNoBody.calls.length, 1);
});

test("redacts the key from network errors and read errors", async () => {
  const network = createClient({
    apiKey: API_KEY,
    apiVersion: "v",
    fetchImpl: async () => {
      throw new Error(`connect failed for ${API_KEY}`);
    },
    sleep: async () => {},
  });
  await assert.rejects(network.get("/v1/balance"), (error) => {
    assert.match(error.message, /request failed/);
    assert.ok(!error.message.includes(API_KEY));
    return true;
  });
  const broken = createClient({
    apiKey: API_KEY,
    apiVersion: "v",
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => { throw new Error(`stream ${API_KEY}`); }, headers: new Headers() }),
    sleep: async () => {},
  });
  await assert.rejects(broken.get("/v1/balance"), (error) => {
    assert.match(error.message, /failed to read response/);
    assert.ok(!error.message.includes(API_KEY));
    return true;
  });
});
