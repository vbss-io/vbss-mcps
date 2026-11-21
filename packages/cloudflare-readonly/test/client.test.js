import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_URL, CloudflareApiError, createClient, isAuthError } from "../src/client.js";
import { json, makeFetch, restFail, restOk, TOKEN } from "./helpers.js";

function build(route) {
  const { fetchImpl, calls } = makeFetch(route);
  const delays = [];
  const client = createClient({ token: TOKEN, fetchImpl, sleep: async (ms) => delays.push(ms) });
  return { client, calls, delays };
}

test("get sends a bearer GET with query parameters and returns the result", async () => {
  const { client, calls } = build(() => restOk({ id: "z1" }));
  const result = await client.get("/zones/z1", { page: 2, skip: undefined, none: null });
  assert.deepEqual(result, { id: "z1" });
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url.origin + "/client/v4", BASE_URL);
  assert.equal(calls[0].url.searchParams.get("page"), "2");
  assert.equal(calls[0].url.searchParams.has("skip"), false);
  assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].body, null);
});

test("graphql posts the query and variables and returns data", async () => {
  const { client, calls } = build(() => json({ data: { ok: true }, errors: null }));
  const data = await client.graphql("query { viewer { zones { zoneTag } } }", { a: 1 });
  assert.deepEqual(data, { ok: true });
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/graphql");
  assert.deepEqual(calls[0].body.variables, { a: 1 });
  assert.equal(calls[0].headers["Content-Type"], "application/json");
});

test("graphql refuses any text containing mutation without calling the network", async () => {
  const { client, calls } = build(() => json({ data: {} }));
  await assert.rejects(client.graphql("mutation { deleteZone(id: 1) { id } }", {}), /mutations are not allowed/);
  await assert.rejects(client.graphql("query { Mutation_log }", {}), /mutations are not allowed/);
  assert.equal(calls.length, 0);
});

test("request refuses methods other than GET and the GraphQL POST", async () => {
  const { client, calls } = build(() => json({}));
  for (const method of ["DELETE", "PUT", "PATCH"]) {
    await assert.rejects(client.request(method, "/zones/z1"), /read-only/);
  }
  await assert.rejects(client.request("POST", "/zones/z1/purge_cache", { body: {} }), /read-only/);
  assert.equal(calls.length, 0);
});

test("429 is retried honoring Retry-After and then succeeds", async () => {
  const { client, calls, delays } = build((_call, n) =>
    n === 1 ? restFail(429, "rate limited", 971, { "retry-after": "2" }) : restOk({ id: "z1" })
  );
  assert.deepEqual(await client.get("/zones/z1"), { id: "z1" });
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [2000]);
});

test("429 without Retry-After uses the default backoff and gives up after the retries", async () => {
  const { client, calls, delays } = build(() => restFail(429, "rate limited"));
  await assert.rejects(client.get("/zones/z1"), (error) => error.status === 429 && /rate limited/.test(error.message));
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [5000, 10000]);
});

test("graphql 429 is retried too", async () => {
  const { client, calls } = build((_call, n) =>
    n === 1 ? restFail(429, "slow", 971, { "retry-after": "1" }) : json({ data: { ok: 1 } })
  );
  assert.deepEqual(await client.graphql("query { a }", {}), { ok: 1 });
  assert.equal(calls.length, 2);
});

test("auth failure becomes an auth error and the token is redacted from the message", async () => {
  const { client } = build(() => restFail(401, `Invalid token ${TOKEN} for Bearer ${TOKEN}`, 1000));
  await assert.rejects(client.get("/user/tokens/verify"), (error) => {
    assert.equal(isAuthError(error), true);
    assert.equal(error.code, 1000);
    assert.ok(!error.message.includes(TOKEN));
    assert.equal(error.message, "unauthorized (/user/tokens/verify)");
    assert.ok(!JSON.stringify(error).includes("Invalid token"));
    return true;
  });
});

test("network failures are wrapped and redacted", async () => {
  const client = createClient({
    token: TOKEN,
    fetchImpl: async () => {
      throw new Error(`socket hang up while sending ${TOKEN}`);
    },
  });
  await assert.rejects(client.get("/zones/z1"), (error) => {
    assert.ok(error instanceof CloudflareApiError);
    assert.ok(!error.message.includes(TOKEN));
    assert.equal(error.message, "network error (/zones/:id)");
    assert.equal(error.code, "network");
    return true;
  });
});

test("non-ok responses without a JSON body use the status text", async () => {
  const { client } = build(() => new Response("<html>bad gateway</html>", { status: 502, statusText: "Bad Gateway" }));
  await assert.rejects(client.get("/zones/z1"), /cloudflare error 502 \(\/zones\/:id\)$/);
  const empty = build(() => new Response("", { status: 500 }));
  await assert.rejects(empty.client.get("/zones/z1"), /cloudflare error 500/);
});

test("ok responses that are not JSON fail", async () => {
  const { client } = build(() => new Response("not json", { status: 200 }));
  await assert.rejects(client.get("/zones/z1"), /not valid JSON/);
  const empty = build(() => new Response("", { status: 200 }));
  await assert.rejects(empty.client.get("/zones/z1"), /not valid JSON/);
});

test("success false on a 200 response and graphql errors are raised", async () => {
  const failing = build(() => json({ success: false, errors: [{ code: 7003, message: "no route" }] }));
  await assert.rejects(failing.client.get("/nope"), (error) => error.code === 7003 && error.message === "cloudflare error (/nope)" && !/no route/.test(error.message));
  const noMessage = build(() => json({ success: false }));
  await assert.rejects(noMessage.client.get("/nope"), /cloudflare error \(\/nope\)/);
  const gql = build(() => json({ data: null, errors: [{ message: `not authorized ${TOKEN}`, extensions: { code: "authz" } }] }));
  await assert.rejects(gql.client.graphql("query { a }", {}), (error) => {
    assert.equal(error.code, "authz");
    assert.equal(error.message, "graphql error (1)");
    assert.ok(!error.message.includes(TOKEN));
    assert.ok(!String(error.detail).includes(TOKEN));
    return true;
  });
  const bare = build(() => json({ data: null, errors: ["plain failure"] }));
  await assert.rejects(bare.client.graphql("query { a }", {}), /graphql error \(1\)/);
});

test("isAuthError only matches 401 and 403", () => {
  assert.equal(isAuthError({ status: 403 }), true);
  assert.equal(isAuthError({ status: 500 }), false);
  assert.equal(isAuthError(undefined), false);
});

function throwingBody(message) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers(),
    text: async () => {
      throw new Error(message);
    },
  };
}

test("an error thrown while reading the response body is wrapped and redacted", async () => {
  const { client } = build(() => throwingBody(`stream reset with Bearer ${TOKEN} and ${TOKEN}`));
  await assert.rejects(client.get("/zones/z1"), (error) => {
    assert.ok(error instanceof CloudflareApiError);
    assert.ok(!error.message.includes(TOKEN));
    assert.equal(error.message, "network error (/zones/:id)");
    assert.equal(error.status, 200);
    return true;
  });
});

test("request refuses GraphQL mutations in any casing, comment or spacing without calling the network", async () => {
  const { client, calls } = build(() => json({ data: {} }));
  const bodies = [
    { query: "mutation { deleteZone(id: 1) { id } }" },
    { query: "MUTATION { a }" },
    { query: "# harmless\nmutation { a }" },
    { query: "m u t a t i o n { a }" },
    { query: "mu#c\ntation { a }" },
    { query: 42 },
    {},
    undefined,
  ];
  for (const body of bodies) {
    await assert.rejects(client.request("POST", "/graphql", { body }), /mutations are not allowed/);
  }
  assert.equal(calls.length, 0);
});

test("request allows a plain GraphQL query POST and refuses non-GET on any other path", async () => {
  const { client, calls } = build(() => json({ data: { ok: true } }));
  const payload = await client.request("POST", "/graphql", { body: { query: "query { viewer { zones { zoneTag } } }" } });
  assert.deepEqual(payload.data, { ok: true });
  assert.equal(calls.length, 1);
  await assert.rejects(client.request("POST", "/graphql/extra", { body: { query: "query { a }" } }), /read-only/);
  await assert.rejects(client.request("post", "/graphql", { body: { query: "query { a }" } }), /read-only/);
  assert.equal(calls.length, 1);
});

test("the client exposes its secret list", () => {
  const { client } = build(() => json({}));
  assert.deepEqual(client.secrets, [TOKEN]);
});
