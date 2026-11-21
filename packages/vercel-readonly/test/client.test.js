import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE_URL, createClient, isAuthError, isExpiredCredential, MAX_JSONL_ROWS, VercelApiError } from "../src/client.js";
import { json, makeFetch, TEAM, TOKEN, vercelFail } from "./helpers.js";

function build(route, teamId = null) {
  const { fetchImpl, calls } = makeFetch(route);
  const delays = [];
  const client = createClient({ token: TOKEN, teamId, fetchImpl, sleep: async (ms) => delays.push(ms) });
  return { client, calls, delays };
}

test("get sends a bearer GET with query parameters and the team id", async () => {
  const { client, calls } = build(() => json({ ok: true }), TEAM);
  assert.deepEqual(await client.get("/v7/deployments", { limit: 5, skip: undefined, none: null }), { ok: true });
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url.origin, BASE_URL);
  assert.equal(calls[0].query.limit, "5");
  assert.equal(calls[0].query.teamId, TEAM);
  assert.equal("skip" in calls[0].query, false);
  assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
});

test("get omits the team id when none is configured", async () => {
  const { client, calls } = build(() => json({}));
  await client.get("/v2/user");
  assert.equal("teamId" in calls[0].query, false);
});

test("request refuses every method except GET without calling the network", async () => {
  const { client, calls } = build(() => json({}));
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    await assert.rejects(client.request(method, "/v9/projects/x"), /read-only/);
  }
  assert.equal(calls.length, 0);
});

test("request refuses relative path segments, plain or encoded, without calling the network", async () => {
  const { client, calls } = build(() => json({}));
  for (const path of ["/v9/projects/..", "/v9/projects/%2e%2e", "/v9/./projects", "/v9/projects/%2E", "/v9/projects/%zz"]) {
    await assert.rejects(client.get(path), /relative segments/, path);
  }
  assert.equal(calls.length, 0);
  await client.get("/v9/projects/a..b");
  assert.equal(calls.length, 1);
});

test("get can skip the team id and the client exposes its secret list", async () => {
  const { client, calls } = build(() => json({ ok: true }), TEAM);
  await client.get("/v5/user/tokens/current", undefined, { team: false });
  assert.equal(calls[0].query.teamId, undefined);
  assert.deepEqual(client.secrets, [TOKEN]);
});

test("an error thrown while reading the response body is wrapped and redacted", async () => {
  const { client } = build(() => ({
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers(),
    text: async () => {
      throw new Error(`stream reset with Bearer ${TOKEN} and ${TOKEN}`);
    },
  }));
  await assert.rejects(client.get("/v2/user"), (error) => {
    assert.ok(error instanceof VercelApiError);
    assert.ok(!error.message.includes(TOKEN));
    assert.equal(error.message, "network error");
    assert.equal(error.status, null);
    return true;
  });
});

test("429 is retried honoring Retry-After and then succeeds", async () => {
  const { client, calls, delays } = build((_call, n) =>
    n === 1 ? vercelFail(429, "Too many requests", { code: "rate_limited", headers: { "retry-after": "4" } }) : json({ ok: 1 })
  );
  assert.deepEqual(await client.get("/v2/user"), { ok: 1 });
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [4000]);
});

test("429 falls back to x-ratelimit-reset, then to the default backoff, and gives up after the retries", async () => {
  const resetSoon = String(Math.ceil(Date.now() / 1000) + 3);
  const reset = build((_call, n) =>
    n === 1 ? vercelFail(429, "slow", { headers: { "x-ratelimit-reset": resetSoon } }) : json({ ok: 1 })
  );
  await reset.client.get("/v2/user");
  assert.ok(reset.delays[0] > 0 && reset.delays[0] <= 4000, `delay ${reset.delays[0]}`);

  const past = build((_call, n) =>
    n === 1 ? vercelFail(429, "slow", { headers: { "x-ratelimit-reset": "1000" } }) : json({ ok: 1 })
  );
  await past.client.get("/v2/user");
  assert.deepEqual(past.delays, [0]);

  const stubborn = build(() => vercelFail(429, "slow"));
  await assert.rejects(stubborn.client.get("/v2/user"), (error) => error.status === 429);
  assert.equal(stubborn.calls.length, 3);
  assert.deepEqual(stubborn.delays, [5000, 10000]);
});

test("auth failure keeps the flags and redacts the token from the message", async () => {
  const { client } = build(() => vercelFail(403, `Not authorized: Invalid token ${TOKEN}`, { invalidToken: true }));
  await assert.rejects(client.get("/v2/user"), (error) => {
    assert.equal(isAuthError(error), true);
    assert.equal(error.invalidToken, true);
    assert.equal(isExpiredCredential(error), true);
    assert.equal(error.code, "forbidden");
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });
});

test("network failures are wrapped and redacted", async () => {
  const client = createClient({
    token: TOKEN,
    fetchImpl: async () => {
      throw new Error(`connect ECONNRESET while sending ${TOKEN}`);
    },
  });
  await assert.rejects(client.get("/v2/user"), (error) => {
    assert.ok(error instanceof VercelApiError);
    assert.ok(!error.message.includes(TOKEN));
    assert.equal(error.message, "network error");
    return true;
  });
});

test("non-ok responses carry only the status and a class, never the body or status text", async () => {
  const html = build(() => new Response("<html>bad gateway</html>", { status: 502, statusText: "Bad Gateway" }));
  await assert.rejects(html.client.get("/v2/user"), (error) => error.message === "vercel error 502" && error.status === 502);
  const empty = build(() => new Response("", { status: 500 }));
  await assert.rejects(empty.client.get("/v2/user"), (error) => error.message === "vercel error 500" && error.code === null);
});

test("ok responses that are not JSON fail", async () => {
  const text = build(() => new Response("not json", { status: 200 }));
  await assert.rejects(text.client.get("/v2/user"), /not valid JSON/);
  const empty = build(() => new Response("", { status: 200 }));
  await assert.rejects(empty.client.get("/v2/user"), /not valid JSON/);
});

test("isExpiredCredential needs an auth status and an invalid or expired signal", () => {
  assert.equal(isExpiredCredential(new VercelApiError("x", { status: 401, code: "token_expired" })), true);
  assert.equal(isExpiredCredential(new VercelApiError("Token expired", { status: 401 })), false);
  assert.equal(isExpiredCredential(new VercelApiError("no access to team", { status: 403 })), false);
  assert.equal(isExpiredCredential(new VercelApiError("expired", { status: 500, code: "expired" })), false);
  assert.equal(isAuthError(undefined), false);
});

test("the observability query is the only POST the client sends, as JSON with the token", async () => {
  const { client, calls } = build(() => json({ data: [] }), TEAM);
  assert.deepEqual(await client.post("/v2/observability/query", { metric: "m" }), { data: [] });
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].path, "/v2/observability/query");
  assert.equal(calls[0].query.teamId, TEAM);
  assert.deepEqual(calls[0].body, { metric: "m" });
  assert.equal(calls[0].headers["Content-Type"], "application/json");
  assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
  await client.post("/v2/observability/query");
  assert.deepEqual(calls[1].body, {});
});

test("every other POST path and every other method still throws before any network call", async () => {
  const { client, calls } = build(() => json({}));
  for (const path of ["/v2/observability/query/", "/v2/observability/schema", "/v9/projects/x", "/v10/projects/x/env", "/v2/observability/queryx"]) {
    await assert.rejects(client.post(path, { a: 1 }), /read-only/, path);
    await assert.rejects(client.request("POST", path, { body: { a: 1 } }), /read-only/, path);
  }
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    await assert.rejects(client.request(method, "/v2/observability/query", { body: {} }), /read-only/);
  }
  assert.equal(calls.length, 0);
});

test("a POST error is retried on 429 like a GET and keeps its status", async () => {
  const { client, calls, delays } = build((_call, n) => (n === 1 ? vercelFail(429, "slow", { headers: { "retry-after": "2" } }) : json({ ok: 1 })));
  assert.deepEqual(await client.post("/v2/observability/query", {}), { ok: 1 });
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [2000]);
  const denied = build(() => vercelFail(402, "needs plus", { code: "payment_required" }));
  await assert.rejects(denied.client.post("/v2/observability/query", {}), (error) => error.status === 402);
});

test("jsonl responses are parsed line by line, tolerating blanks and invalid lines", async () => {
  const body = ['{"a":1}', "", "  ", "not json", '{"a":2}'].join("\n");
  const { client } = build(() => new Response(body, { status: 200 }));
  assert.deepEqual(await client.get("/v1/billing/charges", {}, { format: "jsonl" }), { rows: [{ a: 1 }, { a: 2 }], invalid: 1, truncated: false });
  const empty = build(() => new Response("", { status: 200 }));
  assert.deepEqual(await empty.client.get("/v1/billing/charges", {}, { format: "jsonl" }), { rows: [], invalid: 0, truncated: false });
});

test("jsonl responses stop at the row cap and flag the truncation", async () => {
  const body = "{}\n".repeat(MAX_JSONL_ROWS + 5);
  const { client } = build(() => new Response(body, { status: 200 }));
  const result = await client.get("/v1/billing/charges", {}, { format: "jsonl" });
  assert.equal(result.rows.length, MAX_JSONL_ROWS);
  assert.equal(result.truncated, true);
});

test("jsonl requests still turn error bodies into redacted API errors", async () => {
  const { client } = build(() => vercelFail(403, `no access ${TOKEN}`));
  await assert.rejects(client.get("/v1/billing/charges", {}, { format: "jsonl" }), (error) => {
    assert.equal(error.status, 403);
    assert.ok(!error.message.includes(TOKEN));
    return true;
  });
});
