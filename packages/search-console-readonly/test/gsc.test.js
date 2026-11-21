import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_DIMENSIONS,
  DEFAULT_ROW_LIMIT,
  MAX_PAGES,
  MAX_ROW_LIMIT,
  PAGE_SIZE,
  describeSites,
  fetchSearchRows,
  lagNote,
  resolveRowLimit,
  resolveSite,
  searchAnalytics,
  siteUrlPath,
  validateDimensions,
} from "../src/gsc.js";
import { createEnv, searchRows } from "./helpers.js";

const ACME_QUERY_URL = "https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fwww.acme.test%2F/searchAnalytics/query";

test("the dimension allowlist is exactly the contract list", () => {
  assert.deepEqual(ALLOWED_DIMENSIONS, ["query", "page", "date", "country", "device"]);
});

test("siteUrlPath encodes URL prefixes and domain properties", () => {
  assert.equal(siteUrlPath("https://www.acme.test/"), "https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fwww.acme.test%2F");
  assert.equal(siteUrlPath("sc-domain:globex.test"), "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aglobex.test");
});

test("resolveSite matches site url or project name and rejects the rest", () => {
  const { config } = createEnv();
  assert.equal(resolveSite(config, "https://www.acme.test/").project, "acme-site");
  assert.equal(resolveSite(config, "GLOBEX-APP").siteUrl, "sc-domain:globex.test");
  assert.throws(
    () => resolveSite(config, "https://evil.test/"),
    /not allowed\. Allowed sites: https:\/\/www\.acme\.test\/ \(acme-site\), sc-domain:globex\.test \(globex-app\)/
  );
  assert.throws(() => resolveSite(config, undefined), /not allowed/);
  assert.equal(describeSites(config), "https://www.acme.test/ (acme-site), sc-domain:globex.test (globex-app)");
});

test("validateDimensions enforces the allowlist, uniqueness and the maximum", () => {
  assert.deepEqual(validateDimensions([]), []);
  assert.deepEqual(validateDimensions([" query ", "page"]), ["query", "page"]);
  assert.throws(() => validateDimensions("query"), /dimensions must be an array/);
  assert.throws(() => validateDimensions(["searchAppearance"]), /dimension "searchAppearance" is not allowed/);
  assert.throws(() => validateDimensions(["query", "query"]), /more than once/);
  assert.throws(() => validateDimensions(["query", "page", "date", "country", "device", "query"]), /At most 5/);
});

test("resolveRowLimit defaults, validates and caps", () => {
  assert.equal(resolveRowLimit(undefined), DEFAULT_ROW_LIMIT);
  assert.equal(resolveRowLimit(null), DEFAULT_ROW_LIMIT);
  assert.equal(resolveRowLimit(25), 25);
  assert.equal(resolveRowLimit(10 ** 9), MAX_ROW_LIMIT);
  assert.throws(() => resolveRowLimit(0), /positive integer/);
  assert.throws(() => resolveRowLimit(2.5), /positive integer/);
  assert.throws(() => resolveRowLimit("5"), /positive integer/);
});

test("lagNote only fires when the range reaches the lag window", () => {
  const now = new Date("2026-11-18T12:00:00Z");
  assert.equal(lagNote(new Date("2026-11-14T00:00:00Z"), now), null);
  assert.match(lagNote(new Date("2026-11-15T00:00:00Z"), now), /lags about 3 days/);
  assert.match(lagNote(new Date("2026-11-18T00:00:00Z"), now), /last 3 days/);
});

test("searchAnalytics builds the request and maps rows to named values", async () => {
  const env = createEnv({
    extraConfig: { allowRawQueries: true },
    api: async () =>
      searchRows([
        [["best widgets", "https://www.acme.test/widgets"], 12, 340, 0.0353, 4.2],
        [["widget price", "https://www.acme.test/pricing"], 3, 80, 0.0375, 7.9],
      ]),
  });
  const result = await searchAnalytics(env.ctx, {
    site: "acme-site",
    from: "2026-10-01",
    to: "2026-10-31",
    dimensions: ["query", "page"],
    queryText: "raw",
  });
  const call = env.apiCalls[0];
  assert.equal(call.url, ACME_QUERY_URL);
  assert.equal(call.method, "POST");
  assert.deepEqual(call.body, {
    startDate: "2026-10-01",
    endDate: "2026-10-31",
    dimensions: ["query", "page"],
    rowLimit: DEFAULT_ROW_LIMIT,
    startRow: 0,
  });
  assert.deepEqual(result.site, { siteUrl: "https://www.acme.test/", project: "acme-site" });
  assert.equal(result.returnedRows, 2);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.notes, []);
  assert.deepEqual(result.rows[0], {
    query: "best widgets",
    page: "https://www.acme.test/widgets",
    clicks: 12,
    impressions: 340,
    ctr: 0.0353,
    position: 4.2,
  });
});

test("searchAnalytics without dimensions returns one aggregate row and notes the data lag", async () => {
  const env = createEnv({ api: async () => ({ rows: [{ clicks: 5, impressions: 50, ctr: 0.1, position: 3 }] }) });
  const result = await searchAnalytics(env.ctx, { site: "https://www.acme.test/", from: "2026-11-01", to: "2026-11-18" });
  assert.deepEqual(result.rows, [{ clicks: 5, impressions: 50, ctr: 0.1, position: 3 }]);
  assert.equal(result.notes.length, 1);
  assert.match(result.notes[0], /lags about 3 days/);
  assert.deepEqual(env.apiCalls[0].body.dimensions, []);
});

test("searchAnalytics rejects disallowed input before any API call", async () => {
  const env = createEnv();
  const base = { site: "acme-site", from: "2026-10-01", to: "2026-10-31" };
  await assert.rejects(searchAnalytics(env.ctx, { ...base, site: "https://other.test/" }), /not allowed/);
  await assert.rejects(searchAnalytics(env.ctx, { ...base, dimensions: ["searchAppearance"] }), /not allowed/);
  await assert.rejects(searchAnalytics(env.ctx, { ...base, from: "last week" }), /from must be an ISO date/);
  await assert.rejects(searchAnalytics(env.ctx, { ...base, from: "2026-11-01" }), /before from/);
  await assert.rejects(searchAnalytics(env.ctx, { ...base, rowLimit: 0 }), /rowLimit must be/);
  assert.equal(env.apiCalls.length, 0);
});

test("fetchSearchRows paginates with startRow up to the page cap and flags truncation", async () => {
  const env = createEnv({
    api: async (call) =>
      searchRows(Array.from({ length: call.body.rowLimit }, (_, index) => [[`q${call.body.startRow + index}`], 1, 10, 0.1, 5])),
  });
  const result = await fetchSearchRows(env.client, "https://www.acme.test/", {
    from: "2026-10-01",
    to: "2026-10-31",
    dimensions: ["query"],
    limit: MAX_ROW_LIMIT,
  });
  assert.equal(env.apiCalls.length, MAX_PAGES);
  assert.deepEqual(env.apiCalls.map((call) => call.body.startRow), [0, PAGE_SIZE, PAGE_SIZE * 2, PAGE_SIZE * 3]);
  assert.equal(result.rows.length, PAGE_SIZE * MAX_PAGES);
  assert.equal(result.truncated, true);
  assert.match(result.notes[0], /Row cap reached at 10000 rows/);
  assert.equal(result.rows[PAGE_SIZE].keys[0], `q${PAGE_SIZE}`);
});

test("fetchSearchRows stops on a short page and respects a small limit", async () => {
  const env = createEnv({ api: async () => searchRows([[["a"], 1, 2, 0.5, 1]]) });
  const result = await fetchSearchRows(env.client, "https://www.acme.test/", {
    from: "2026-10-01",
    to: "2026-10-31",
    dimensions: ["query"],
    limit: 5,
  });
  assert.equal(env.apiCalls.length, 1);
  assert.equal(env.apiCalls[0].body.rowLimit, 5);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.notes, []);
});

test("fetchSearchRows handles an empty answer and missing or invalid values", async () => {
  const empty = createEnv({ api: async () => ({}) });
  const none = await fetchSearchRows(empty.client, "https://www.acme.test/", { from: "2026-10-01", to: "2026-10-31", dimensions: [], limit: 10 });
  assert.deepEqual(none.rows, []);
  assert.equal(none.truncated, false);

  const odd = createEnv({ api: async () => ({ rows: [{ clicks: "x", impressions: null, ctr: "" }] }) });
  const result = await fetchSearchRows(odd.client, "https://www.acme.test/", { from: "2026-10-01", to: "2026-10-31", dimensions: ["query"], limit: 10 });
  assert.deepEqual(result.rows, [{ keys: [""], clicks: null, impressions: null, ctr: null, position: null }]);
});

test("resolveSite matches a URL-prefix reference given without the trailing slash", () => {
  const { config } = createEnv();
  assert.equal(resolveSite(config, "https://www.acme.test").project, "acme-site");
  assert.equal(resolveSite(config, "sc-domain:globex.test").project, "globex-app");
  assert.throws(() => resolveSite(config, "https://www.acme.test/other"), /not allowed/);
});

test("searchAnalytics resolves a slashless site and queries the normalised property", async () => {
  const env = createEnv({ api: async () => searchRows([[["q"], 1, 2, 0.5, 1]]) });
  const result = await searchAnalytics(env.ctx, { site: "https://www.acme.test", from: "2026-10-01", to: "2026-10-31", dimensions: ["query"] });
  assert.equal(result.site.siteUrl, "https://www.acme.test/");
  assert.equal(env.apiCalls[0].url, ACME_QUERY_URL);
});

test("fetchSearchRows trims an oversized batch to the requested limit", async () => {
  const env = createEnv({
    api: async () => searchRows(Array.from({ length: 8 }, (_, index) => [[`q${index}`], 1, 2, 0.5, 1])),
  });
  const result = await fetchSearchRows(env.client, "https://www.acme.test/", {
    from: "2026-10-01",
    to: "2026-10-31",
    dimensions: ["query"],
    limit: 5,
  });
  assert.equal(result.rows.length, 5);
  assert.deepEqual(result.rows.map((row) => row.keys[0]), ["q0", "q1", "q2", "q3", "q4"]);
  assert.equal(result.truncated, true);
  assert.equal(env.apiCalls.length, 1);
});

test("searchAnalytics never returns more rows than rowLimit", async () => {
  const env = createEnv({
    api: async () => searchRows(Array.from({ length: 6 }, (_, index) => [[`q${index}`], 1, 2, 0.5, 1])),
  });
  const result = await searchAnalytics(env.ctx, { site: "acme-site", from: "2026-10-01", to: "2026-10-31", dimensions: ["query"], rowLimit: 2 });
  assert.equal(result.returnedRows, 2);
  assert.equal(result.rows.length, 2);
});
