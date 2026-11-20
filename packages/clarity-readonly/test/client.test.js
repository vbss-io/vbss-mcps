import assert from "node:assert/strict";
import test from "node:test";
import { ClarityApiError, createClient, isAuthError } from "../src/client.js";
import { json, makeFetch, TOKEN_A } from "./helpers.js";

test("getInsights sends a GET with bearer token and dimension params", async () => {
  const { fetchImpl, calls } = makeFetch(() => json([]));
  const client = createClient({ token: TOKEN_A, fetchImpl });
  const result = await client.getInsights({ numOfDays: 2, dimensions: ["OS", "Country/Region"] });
  assert.deepEqual(result, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url.origin, "https://www.clarity.ms");
  assert.equal(calls[0].path, "/export-data/api/v1/project-live-insights");
  assert.deepEqual(calls[0].query, { numOfDays: "2", dimension1: "OS", dimension2: "Country/Region" });
  assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN_A}`);
});

test("getInsights works without dimensions", async () => {
  const { fetchImpl, calls } = makeFetch(() => json([]));
  await createClient({ token: TOKEN_A, fetchImpl }).getInsights({ numOfDays: 1 });
  assert.deepEqual(calls[0].query, { numOfDays: "1" });
});

test("HTTP errors are typed, redacted and never retried", async () => {
  const { fetchImpl, calls } = makeFetch(() => json({ message: `bad token ${TOKEN_A}` }, { status: 401 }));
  const client = createClient({ token: TOKEN_A, fetchImpl });
  await assert.rejects(client.getInsights({ numOfDays: 1 }), (error) => {
    assert.ok(error instanceof ClarityApiError);
    assert.equal(error.status, 401);
    assert.ok(isAuthError(error));
    assert.doesNotMatch(error.message, new RegExp(TOKEN_A));
    assert.match(error.message, /\[REDACTED\]/);
    return true;
  });
  assert.equal(calls.length, 1);
});

test("429 is flagged as quota exceeded, plain text bodies are tolerated", async () => {
  const { fetchImpl } = makeFetch(() => new Response("Exceeded daily limit", { status: 429 }));
  const client = createClient({ token: TOKEN_A, fetchImpl });
  await assert.rejects(client.getInsights({ numOfDays: 1 }), (error) => {
    assert.equal(error.quotaExceeded, true);
    assert.match(error.message, /Exceeded daily limit/);
    return true;
  });
});

test("empty error bodies fall back to the status text", async () => {
  const { fetchImpl } = makeFetch(() => new Response("", { status: 500, statusText: "Server Error" }));
  await assert.rejects(createClient({ token: TOKEN_A, fetchImpl }).getInsights({ numOfDays: 1 }), /HTTP 500: Server Error/);
});

test("network failures are redacted", async () => {
  const fetchImpl = async () => {
    throw new Error(`connect failed for ${TOKEN_A}`);
  };
  await assert.rejects(createClient({ token: TOKEN_A, fetchImpl }).getInsights({ numOfDays: 1 }), (error) => {
    assert.match(error.message, /request failed/);
    assert.doesNotMatch(error.message, new RegExp(TOKEN_A));
    assert.equal(error.status, null);
    return true;
  });
  assert.equal(isAuthError(null), false);
});

test("unreadable and non JSON bodies are rejected", async () => {
  const unreadable = async () => ({
    ok: true,
    status: 200,
    text: async () => {
      throw new Error("stream broke");
    },
  });
  await assert.rejects(createClient({ token: TOKEN_A, fetchImpl: unreadable }).getInsights({ numOfDays: 1 }), /failed to read response/);
  const html = async () => new Response("<html></html>", { status: 200 });
  await assert.rejects(createClient({ token: TOKEN_A, fetchImpl: html }).getInsights({ numOfDays: 1 }), /not valid JSON/);
  const empty = async () => new Response("", { status: 200 });
  await assert.rejects(createClient({ token: TOKEN_A, fetchImpl: empty }).getInsights({ numOfDays: 1 }), /not valid JSON/);
});
