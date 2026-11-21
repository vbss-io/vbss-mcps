import { test } from "node:test";
import assert from "node:assert/strict";
import { AzureRestError, classifyError, classifyStatus, describeFailure, failureNote, isPermissionDenied } from "../src/errors.js";
import { createRestClient, MANAGEMENT_AUDIENCE, VAULT_AUDIENCE } from "../src/rest.js";

const MGMT = "https://management.azure.com/subscriptions/s/providers/Microsoft.Compute/locations/l/usages?api-version=1";
const VAULT = "https://kv-test.vault.azure.net/secrets?api-version=2025-07-01&maxresults=25";

function response(status, body, headers = {}) {
  return {
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function setup(responses, options = {}) {
  const requests = [];
  const sleeps = [];
  const audiences = [];
  let index = 0;
  const client = createRestClient({
    credential: {
      getToken: async (audience) => {
        audiences.push(audience);
        return { token: "tok-secret", expiresOnTimestamp: options.expiresOnTimestamp ?? 10_000_000 };
      },
    },
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next instanceof Error) throw next;
      return next;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => options.now ?? 1000,
    ...options.client,
  });
  return { client, requests, sleeps, audiences };
}

test("GET sends the bearer token with the management audience and parses the body", async () => {
  const { client, requests, audiences } = setup([response(200, { value: [1] })]);
  const result = await client.get(MGMT);
  assert.deepEqual(result, { status: 200, body: { value: [1] } });
  assert.equal(requests[0].init.method, "GET");
  assert.equal(requests[0].init.headers.authorization, "Bearer tok-secret");
  assert.equal(requests[0].init.body, undefined);
  assert.deepEqual(audiences, [MANAGEMENT_AUDIENCE]);
});

test("vault hosts use the vault audience and tokens are cached until close to expiry", async () => {
  const { client, audiences } = setup([response(200, {})], { now: 1000, expiresOnTimestamp: 1_000_000 });
  await client.get(VAULT);
  await client.get(VAULT);
  await client.get(MGMT);
  assert.deepEqual(audiences, [VAULT_AUDIENCE, MANAGEMENT_AUDIENCE]);
  const late = setup([response(200, {})], { now: 999_999, expiresOnTimestamp: 1_000_000 });
  await late.client.get(VAULT);
  await late.client.get(VAULT);
  assert.equal(late.audiences.length, 2);
});

test("a token without expiry is cached for a few minutes", async () => {
  const requests = [];
  let tokens = 0;
  const client = createRestClient({
    credential: {
      getToken: async () => {
        tokens += 1;
        return { token: "t" };
      },
    },
    fetchImpl: async (url) => {
      requests.push(url);
      return response(200, {});
    },
    now: () => 0,
  });
  await client.get(MGMT);
  await client.get(MGMT);
  assert.equal(tokens, 1);
});

test("204 and invalid JSON bodies come back as null", async () => {
  const { client } = setup([response(204, ""), response(200, "not json")]);
  assert.equal((await client.get(MGMT)).body, null);
  assert.equal((await client.get(MGMT)).body, null);
  const failing = setup([{ status: 200, headers: { get: () => null }, text: async () => { throw new Error("stream"); } }]);
  assert.equal((await failing.client.get(MGMT)).body, null);
});

test("429 and 5xx are retried honoring Retry-After and then succeed", async () => {
  const { client, sleeps } = setup([
    response(429, "slow down body", { "retry-after": "7" }),
    response(503, "unavailable", { "retry-after": "60" }),
    response(529, "busy"),
    response(200, { ok: true }),
  ]);
  const result = await client.get(MGMT);
  assert.deepEqual(result.body, { ok: true });
  assert.deepEqual(sleeps, [7000, 60000, 4000]);
});

test("a Retry-After above the cap stops the retries and returns throttled with the hint", async () => {
  const { client, requests, sleeps } = setup([response(503, "x", { "retry-after": "120" }), response(200, {})]);
  await assert.rejects(
    () => client.get(MGMT),
    (error) => error.message === "throttled" && error.statusCode === 503 && error.retryAfterMs === 120000
  );
  assert.equal(requests.length, 1);
  assert.deepEqual(sleeps, []);
});

test("retry exhaustion throws a class without the response text", async () => {
  const { client, sleeps } = setup([response(429, "leaky body with secret", { "retry-after": "abc" })], { client: { maxRetries: 2 } });
  await assert.rejects(
    () => client.get(MGMT, { resource: "usages", service: "quotas" }),
    (error) => {
      assert.ok(error instanceof AzureRestError);
      assert.equal(error.message, "throttled");
      assert.equal(error.statusCode, 429);
      assert.doesNotMatch(JSON.stringify(error), /secret/);
      return true;
    }
  );
  assert.deepEqual(sleeps, [1000, 2000]);
});

test("HTTP errors map to classes naming the resource, not the body", async () => {
  for (const [status, expected] of [
    [403, "permission denied (keyvault)"],
    [401, "unauthorized"],
    [404, "not found (keyvault)"],
    [400, "bad request"],
    [500, "azure error 500"],
  ]) {
    const { client } = setup([response(status, "private details")]);
    await assert.rejects(() => client.get(VAULT, { resource: "keyvault" }), { message: expected });
  }
});

test("network and token failures become classes", async () => {
  const { client } = setup([new Error("getaddrinfo ENOTFOUND secret-host")]);
  await assert.rejects(() => client.get(MGMT), { message: "network error" });
  const noToken = createRestClient({
    credential: {
      getToken: async () => {
        throw new Error("AADSTS70043 refresh token expired for user@example.com");
      },
    },
    fetchImpl: async () => response(200, {}),
  });
  await assert.rejects(() => noToken.get(MGMT), { message: "cli auth failed" });
});

test("only the allow-listed Cost Management POST endpoints are accepted", async () => {
  const { client, requests } = setup([response(200, { ok: 1 })]);
  const base = "https://management.azure.com/subscriptions/s/providers/Microsoft.CostManagement";
  await client.post(`${base}/query?api-version=1`, { a: 1 });
  await client.post(`${base}/forecast?api-version=1`, { a: 1 });
  assert.equal(requests[0].init.method, "POST");
  assert.equal(requests[0].init.headers["content-type"], "application/json");
  assert.equal(requests[0].init.body, '{"a":1}');
  for (const url of [
    "https://management.azure.com/subscriptions/s/resourceGroups/rg?api-version=1",
    `${base}/exports?api-version=1`,
    "https://management.azure.com/subscriptions/s/providers/Microsoft.Compute/virtualMachines/vm/start?api-version=1",
    VAULT,
  ]) {
    await assert.rejects(() => client.post(url, {}), { message: "method not allowed" });
  }
  assert.equal(requests.length, 2);
});

test("other verbs, foreign hosts, plain http and invalid urls are refused before any request", async () => {
  const { client, requests, audiences } = setup([response(200, {})]);
  await assert.rejects(() => client.get("https://evil.example.com/x"), { message: "host not allowed" });
  await assert.rejects(() => client.get("http://management.azure.com/x"), { message: "host not allowed" });
  await assert.rejects(() => client.get("https://management.azure.com.evil.net/x"), { message: "host not allowed" });
  await assert.rejects(() => client.get("https://a.vault.azure.net.evil.net/x"), { message: "host not allowed" });
  await assert.rejects(() => client.get("not a url"), { message: "invalid url" });
  assert.equal(requests.length, 0);
  assert.equal(audiences.length, 0);
});

test("getPaged follows same-origin nextLink and ignores foreign or invalid links", async () => {
  const page1 = response(200, { value: [1, 2], nextLink: `${VAULT}&page=2` });
  const page2 = response(200, { value: [3], nextLink: "https://evil.example.com/steal" });
  const { client, requests } = setup([page1, page2]);
  const result = await client.getPaged(VAULT, { resource: "keyvault" });
  assert.deepEqual(result, { items: [1, 2, 3], truncated: false });
  assert.equal(requests.length, 2);
  const invalid = setup([response(200, { value: [1], nextLink: "::bad::" }), response(200, { value: [2] })]);
  assert.deepEqual((await invalid.client.getPaged(VAULT)).items, [1]);
  const numeric = setup([response(200, { value: [1], nextLink: 5 })]);
  assert.deepEqual((await numeric.client.getPaged(VAULT)).items, [1]);
  const empty = setup([response(200, "")]);
  assert.deepEqual((await empty.client.getPaged(VAULT)).items, []);
});

test("getPaged stops at the page cap and reports truncation", async () => {
  const { client, requests } = setup([response(200, { value: [1], nextLink: VAULT })]);
  const result = await client.getPaged(VAULT, { maxPages: 3 });
  assert.equal(requests.length, 3);
  assert.deepEqual(result, { items: [1, 1, 1], truncated: true });
});

test("classification helpers cover the error shapes", () => {
  assert.equal(classifyStatus(429, "r"), "throttled");
  assert.equal(classifyError(new AzureRestError("throttled"), { resource: "r" }), "throttled");
  assert.equal(classifyError({ statusCode: 403 }, { resource: "cost" }), "permission denied (cost)");
  assert.equal(classifyError({ status: 404 }, { resource: "cost" }), "not found (cost)");
  assert.equal(classifyError(new Error("fetch failed"), { resource: "r" }), "network error");
  assert.equal(classifyError(new Error("Please run 'az login'"), { resource: "r" }), "cli auth failed");
  assert.equal(classifyError(new Error("whatever leaked"), { resource: "r" }), "azure error");
  assert.equal(classifyError(undefined, { resource: "r" }), "azure error");
  assert.equal(classifyError({ statusCode: 401 }, {}), "unauthorized");
  assert.equal(classifyError({ statusCode: 400 }, {}), "bad request");
  assert.equal(isPermissionDenied("permission denied (x)"), true);
  assert.equal(isPermissionDenied("not found (x)"), false);
});

test("describeFailure names the missing role only for permission errors", () => {
  assert.deepEqual(describeFailure({ statusCode: 403 }, "metrics"), { errorClass: "permission denied (metrics)", role: "Monitoring Reader" });
  assert.deepEqual(describeFailure({ statusCode: 403 }, "keyvault", { resource: "keyvault" }), {
    errorClass: "permission denied (keyvault)",
    role: "Key Vault Reader",
  });
  assert.deepEqual(describeFailure({ statusCode: 403 }, "unmapped"), { errorClass: "permission denied (unmapped)", role: null });
  assert.deepEqual(describeFailure({ statusCode: 500 }, "cost"), {
    errorClass: "azure error 500",
    role: null,
  });
  assert.equal(
    failureNote("acme/sub", "key vault x", { errorClass: "permission denied (keyvault)", role: "Key Vault Reader" }),
    "acme/sub: key vault x unavailable: permission denied (keyvault) (missing role: Key Vault Reader)"
  );
  assert.equal(failureNote("l", "f", { errorClass: "throttled", role: null }), "l: f unavailable: throttled");
});

test("the default sleep waits for Retry-After before retrying", async () => {
  const replies = [response(429, "", { "retry-after": "0" }), response(200, { ok: true })];
  const client = createRestClient({
    credential: { getToken: async () => ({ token: "t", expiresOnTimestamp: Date.now() + 600000 }) },
    fetchImpl: async () => replies.shift(),
  });
  assert.deepEqual((await client.get(MGMT)).body, { ok: true });
});

test("getPaged follows nextLink only on the same collection path, never a single-secret path", async () => {
  const single = "https://kv-test.vault.azure.net/secrets/api-key?api-version=2025-07-01";
  const { client, requests } = setup([response(200, { value: [1], nextLink: single }), response(200, { value: ["leak"] })]);
  assert.deepEqual((await client.getPaged(VAULT)).items, [1]);
  assert.equal(requests.length, 1);
  const sibling = "https://kv-test.vault.azure.net/keys?api-version=2025-07-01";
  const other = setup([response(200, { value: [1], nextLink: sibling }), response(200, { value: [2] })]);
  assert.deepEqual((await other.client.getPaged(VAULT)).items, [1]);
  const skip = `${VAULT}&$skiptoken=abc`;
  const same = setup([response(200, { value: [1], nextLink: skip.replace("/secrets?", "/SECRETS?") }), response(200, { value: [2] })]);
  assert.deepEqual((await same.client.getPaged(VAULT)).items, [1, 2]);
});

test("per-call retry and sleep overrides are honored", async () => {
  const slept = [];
  const { client, requests } = setup([response(503, "x")]);
  await assert.rejects(() => client.get(MGMT, { maxRetries: 0 }), { message: "azure error 503", statusCode: 503 });
  assert.equal(requests.length, 1);
  const retrying = setup([response(503, "x"), response(200, {})]);
  await retrying.client.get(MGMT, { sleep: async (ms) => slept.push(ms) });
  assert.deepEqual(slept, [1000]);
  assert.deepEqual(retrying.sleeps, []);
});

test("a throttled error carries the Retry-After hint for the caller", async () => {
  const { client } = setup([response(429, "x", { "retry-after": "9" })]);
  await assert.rejects(() => client.get(MGMT, { maxRetries: 0 }), (error) => error.retryAfterMs === 9000 && error.message === "throttled");
});
