import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { AGGREGATION_TYPES, DATA_STATES, fetchBulkRows, resolveChoice, searchAnalytics } from "../src/gsc.js";
import { registerTools } from "../src/tools.js";
import { assertAllowedRequest, GoogleApiError } from "../src/http.js";
import { createEnv, makeFakeServer, parseText, searchRows } from "./helpers.js";

const BASE = { site: "acme-site", from: "2026-10-01", to: "2026-10-31" };
const QUERY_ROWS = searchRows([
  [["best widgets", "https://www.acme.test/widgets?utm=1#top"], 12, 340, 0.0353, 4.2],
  [["rare thing", "https://www.acme.test/rare"], 1, 4, 0.25, 9],
  [["mail jane@example.test", "https://www.acme.test/mail"], 2, 90, 0.02, 5],
  [["order 12345678", "https://www.acme.test/order"], 2, 90, 0.02, 5],
]);

test("type, dataState and aggregationType are sent to the API only when given", async () => {
  const env = createEnv({ api: async () => ({}) });
  await searchAnalytics(env.ctx, BASE);
  assert.deepEqual(Object.keys(env.apiCalls[0].body).sort(), ["dimensions", "endDate", "rowLimit", "startDate", "startRow"]);
  await searchAnalytics(env.ctx, { ...BASE, type: "image", dataState: "all", aggregationType: "byPage" });
  const body = env.apiCalls[1].body;
  assert.equal(body.type, "image");
  assert.equal(body.dataState, "all");
  assert.equal(body.aggregationType, "byPage");
});

test("invalid type, dataState and aggregationType are rejected before any call", async () => {
  const env = createEnv();
  await assert.rejects(searchAnalytics(env.ctx, { ...BASE, type: "podcast" }), /type must be one of/);
  await assert.rejects(searchAnalytics(env.ctx, { ...BASE, dataState: "hourly_all" }), /dataState must be one of final, all/);
  await assert.rejects(searchAnalytics(env.ctx, { ...BASE, aggregationType: "x" }), /aggregationType must be one of/);
  assert.equal(env.apiCalls.length, 0);
  assert.equal(resolveChoice(undefined, DATA_STATES, "x"), undefined);
  assert.equal(resolveChoice(" byPage ", AGGREGATION_TYPES, "x"), "byPage");
});

test("the default queryText none hides the query text and strips page query strings", async () => {
  const env = createEnv({ api: async () => QUERY_ROWS });
  const result = await searchAnalytics(env.ctx, { ...BASE, dimensions: ["query", "page"] });
  assert.equal(result.queryText, "none");
  assert.equal(result.rows.length, 4);
  assert.ok(result.rows.every((row) => !("query" in row)));
  assert.equal(result.rows[0].page, "https://www.acme.test/widgets");
  assert.ok(!JSON.stringify(result).includes("best widgets"));
  assert.ok(!JSON.stringify(result).includes("utm=1"));
  assert.ok(result.notes.some((note) => /Query text is hidden/.test(note)));
  assert.equal(result.suppressedQueries, 0);
});

test("queryText redacted drops rows below the floor and rows with personal data", async () => {
  const env = createEnv({ api: async () => QUERY_ROWS });
  const result = await searchAnalytics(env.ctx, { ...BASE, dimensions: ["query"], queryText: "redacted" });
  assert.deepEqual(result.rows.map((row) => row.query), ["best widgets"]);
  assert.equal(result.suppressedQueries, 3);
  assert.equal(result.returnedRows, 1);
  assert.ok(result.notes.some((note) => /3 query rows were suppressed/.test(note)));
  assert.ok(!JSON.stringify(result).includes("jane@"));
});

test("queryText raw needs the operator switch and still applies the impression floor", async () => {
  const blocked = createEnv({ api: async () => QUERY_ROWS });
  await assert.rejects(searchAnalytics(blocked.ctx, { ...BASE, dimensions: ["query"], queryText: "raw" }), /GSC_ALLOW_RAW_QUERIES=1/);
  assert.equal(blocked.apiCalls.length, 0);
  const allowed = createEnv({ api: async () => QUERY_ROWS, extraConfig: { allowRawQueries: true, minImpressions: 10 } });
  const result = await searchAnalytics(allowed.ctx, { ...BASE, dimensions: ["query"], queryText: "raw" });
  assert.deepEqual(result.rows.map((row) => row.query), ["best widgets", "mail jane@example.test", "order 12345678"]);
  assert.equal(result.suppressedQueries, 1);
});

test("aggregate dimensions are unaffected by the query text mode", async () => {
  const env = createEnv({ api: async () => searchRows([[["2026-10-01", "DESKTOP"], 3, 30, 0.1, 6]]) });
  const result = await searchAnalytics(env.ctx, { ...BASE, dimensions: ["date", "device"] });
  assert.deepEqual(result.rows, [{ date: "2026-10-01", device: "DESKTOP", clicks: 3, impressions: 30, ctr: 0.1, position: 6 }]);
  assert.equal(result.type, "web");
  assert.equal(result.dataState, "final");
});

test("the API first incomplete date replaces the fixed lag note", async () => {
  const env = createEnv({
    api: async () => ({ ...searchRows([[["2026-11-16"], 3, 30, 0.1, 6]]), metadata: { first_incomplete_date: "2026-11-17" } }),
  });
  const result = await searchAnalytics(env.ctx, { site: "acme-site", from: "2026-11-01", to: "2026-11-18", dimensions: ["date"], dataState: "all" });
  assert.equal(result.firstIncompleteDate, "2026-11-17");
  assert.equal(result.notes.length, 1);
  assert.match(result.notes[0], /incomplete from 2026-11-17/);
  assert.ok(!result.notes.some((note) => /lags about 3 days/.test(note)));
  const early = await searchAnalytics(env.ctx, { site: "acme-site", from: "2026-11-01", to: "2026-11-10", dimensions: ["date"], dataState: "all" });
  assert.deepEqual(early.notes, []);
});

test("the earliest first incomplete date across pages wins and bad values are ignored", async () => {
  const dates = ["2026-11-17", "2026-11-16", "garbage"];
  let page = 0;
  const env = createEnv({
    api: async () => ({
      rows: Array.from({ length: 25000 }, () => ({ keys: ["2026-11-01"], clicks: 1, impressions: 2, ctr: 0.5, position: 1 })),
      metadata: { first_incomplete_date: dates[page++] },
    }),
  });
  const result = await fetchBulkRows(env.client, "https://www.acme.test/", { from: "2026-11-01", to: "2026-11-18", dimensions: ["date"] });
  assert.equal(result.firstIncompleteDate, "2026-11-16");
  assert.equal(env.apiCalls.length, 2);
  assert.equal(env.apiCalls[0].body.rowLimit, 25000);
  assert.equal(result.truncated, true);
  assert.match(result.notes[0], /Row cap reached at 50000 rows.*max 50000/);
});

test("filters are sent as an and group", async () => {
  const env = createEnv({ api: async () => ({}) });
  await fetchBulkRows(env.client, "https://www.acme.test/", {
    from: "2026-11-01",
    to: "2026-11-18",
    dimensions: ["date"],
    filters: [{ dimension: "query", operator: "includingRegex", expression: "acme" }],
  });
  assert.deepEqual(env.apiCalls[0].body.dimensionFilterGroups, [
    { groupType: "and", filters: [{ dimension: "query", operator: "includingRegex", expression: "acme" }] },
  ]);
});

test("the search_analytics tool exposes the new parameters with queryText defaulting to none", async () => {
  const env = createEnv({ api: async () => QUERY_ROWS });
  const server = makeFakeServer();
  registerTools(server, env.ctx);
  const schema = z.object(server.tools.get("search_analytics").schema);
  assert.equal(schema.safeParse({ ...BASE, type: "discover", dataState: "all", aggregationType: "byProperty", queryText: "redacted" }).success, true);
  assert.equal(schema.safeParse({ ...BASE, type: "podcast" }).success, false);
  assert.equal(schema.safeParse({ ...BASE, queryText: "full" }).success, false);
  const result = parseText(await server.call("search_analytics", { ...BASE, dimensions: ["query"] }));
  assert.equal(result.queryText, "none");
  const raw = await server.call("search_analytics", { ...BASE, dimensions: ["query"], queryText: "raw" });
  assert.equal(raw.isError, true);
  assert.match(raw.content[0].text, /GSC_ALLOW_RAW_QUERIES=1/);
});

test("the client only allows GET on sites and sitemaps and POST on the two read-only query endpoints", async () => {
  const site = "https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fwww.acme.test%2F";
  for (const url of [`${site}`, `${site}/sitemaps`, `${site}/sitemaps?sitemapIndex=x`, `${site}/sitemaps/feed`, "https://www.googleapis.com/webmasters/v3/sites"]) {
    assert.doesNotThrow(() => assertAllowedRequest("GET", url), url);
  }
  for (const url of [`${site}/searchAnalytics/query`, "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect"]) {
    assert.doesNotThrow(() => assertAllowedRequest("POST", url), url);
  }
  const blocked = [
    ["POST", `${site}/sitemaps`],
    ["POST", site],
    ["POST", `${site}/sitemaps/feed`],
    ["GET", `${site}/searchAnalytics/query`],
    ["GET", "https://www.googleapis.com/oauth2/v2/userinfo"],
    ["GET", "https://evil.test/webmasters/v3/sites"],
    ["PUT", `${site}/sitemaps/feed`],
    ["DELETE", `${site}/sitemaps/feed`],
    ["DELETE", site],
    ["PATCH", site],
    ["POST", "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect/extra"],
    ["POST", "https://searchconsole.googleapis.com/v1/urlTestingTools/mobileFriendlyTest:run"],
  ];
  for (const [method, url] of blocked) {
    assert.throws(() => assertAllowedRequest(method, url), GoogleApiError, `${method} ${url}`);
  }
  const env = createEnv();
  await assert.rejects(env.client.request("POST", `${site}/sitemaps`, {}), /not on the read-only allowlist/);
  await assert.rejects(env.client.request("DELETE", `${site}/sitemaps/feed`), /not on the read-only allowlist/);
  assert.equal(env.apiCalls.length, 0);
  assert.equal(env.tokenCalls.length, 0);
});
