import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_DIMENSIONS,
  ALLOWED_METRICS,
  DEFAULT_ROW_LIMIT,
  MAX_PAGES,
  MAX_ROW_LIMIT,
  PAGE_SIZE,
  describeProperties,
  fetchReportRows,
  resolveLimit,
  resolveProperty,
  runReport,
  validateNames,
} from "../src/ga4.js";
import { createEnv, reportRows } from "./helpers.js";

test("the allowlists are exactly the contract lists", () => {
  assert.deepEqual(ALLOWED_METRICS, [
    "activeUsers",
    "newUsers",
    "sessions",
    "engagedSessions",
    "screenPageViews",
    "keyEvents",
    "conversions",
    "totalRevenue",
    "purchaseRevenue",
    "transactions",
    "engagementRate",
    "averageSessionDuration",
    "eventCount",
    "sessionKeyEventRate",
    "userKeyEventRate",
  ]);
  assert.deepEqual(ALLOWED_DIMENSIONS, [
    "date",
    "month",
    "sessionDefaultChannelGroup",
    "sessionSource",
    "deviceCategory",
    "country",
    "pagePath",
    "landingPage",
    "eventName",
    "sessionMedium",
    "sessionSourceMedium",
    "firstUserDefaultChannelGroup",
    "newVsReturning",
  ]);
});

test("resolveProperty matches id, properties/ prefix and project name and rejects the rest", () => {
  const { config } = createEnv();
  assert.equal(resolveProperty(config, "111111111").project, "acme-site");
  assert.equal(resolveProperty(config, "properties/222222222").project, "globex-app");
  assert.equal(resolveProperty(config, "GLOBEX-APP").id, "222222222");
  assert.throws(() => resolveProperty(config, "333333333"), /not allowed\. Allowed properties: 111111111 \(acme-site\), 222222222 \(globex-app\)/);
  assert.throws(() => resolveProperty(config, undefined), /not allowed/);
  assert.equal(describeProperties(config), "111111111 (acme-site), 222222222 (globex-app)");
});

test("validateNames enforces allowlist, bounds and uniqueness", () => {
  const options = { min: 1, max: 2 };
  assert.deepEqual(validateNames([" sessions "], ALLOWED_METRICS, "metric", options), ["sessions"]);
  assert.throws(() => validateNames("sessions", ALLOWED_METRICS, "metric", options), /metrics must be an array/);
  assert.throws(() => validateNames([], ALLOWED_METRICS, "metric", options), /At least 1 metric/);
  assert.throws(() => validateNames(["a", "b", "c"], ALLOWED_METRICS, "metric", options), /At most 2 metrics/);
  assert.throws(() => validateNames(["bounceRate"], ALLOWED_METRICS, "metric", options), /metric "bounceRate" is not allowed/);
  assert.throws(() => validateNames(["sessions", "sessions"], ALLOWED_METRICS, "metric", options), /more than once/);
});

test("resolveLimit defaults, validates and caps", () => {
  assert.equal(resolveLimit(undefined), DEFAULT_ROW_LIMIT);
  assert.equal(resolveLimit(null), DEFAULT_ROW_LIMIT);
  assert.equal(resolveLimit(50), 50);
  assert.equal(resolveLimit(999999), MAX_ROW_LIMIT);
  assert.throws(() => resolveLimit(0), /positive integer/);
  assert.throws(() => resolveLimit(1.5), /positive integer/);
  assert.throws(() => resolveLimit("10"), /positive integer/);
});

test("runReport builds the Data API request and maps rows to named values", async () => {
  const env = createEnv({
    api: async () =>
      reportRows([
        [["20261101", "Organic Search"], [120, 80.5]],
        [["20261102", "Direct"], ["", "n/a"]],
      ]),
  });
  const result = await runReport(env.ctx, {
    property: "acme-site",
    from: "2026-11-01",
    to: "2026-11-02",
    metrics: ["activeUsers", "totalRevenue"],
    dimensions: ["date", "sessionDefaultChannelGroup"],
  });
  const call = env.apiCalls[0];
  assert.equal(call.url, "https://analyticsdata.googleapis.com/v1beta/properties/111111111:runReport");
  assert.equal(call.method, "POST");
  assert.deepEqual(call.body, {
    dateRanges: [{ startDate: "2026-11-01", endDate: "2026-11-02" }],
    metrics: [{ name: "activeUsers" }, { name: "totalRevenue" }],
    dimensions: [{ name: "date" }, { name: "sessionDefaultChannelGroup" }],
    limit: DEFAULT_ROW_LIMIT,
    offset: 0,
    keepEmptyRows: false,
    returnPropertyQuota: true,
  });
  assert.deepEqual(result.property, { id: "111111111", project: "acme-site" });
  assert.equal(result.totalRows, 2);
  assert.equal(result.returnedRows, 2);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.rows, [
    { date: "20261101", sessionDefaultChannelGroup: "Organic Search", activeUsers: 120, totalRevenue: 80.5 },
    { date: "20261102", sessionDefaultChannelGroup: "Direct", activeUsers: null, totalRevenue: null },
  ]);
});

test("runReport without dimensions returns a single aggregate row", async () => {
  const env = createEnv({ api: async () => reportRows([[[], [42]]]) });
  const result = await runReport(env.ctx, { property: "111111111", from: "2026-11-01", to: "2026-11-30", metrics: ["sessions"] });
  assert.deepEqual(result.rows, [{ sessions: 42 }]);
  assert.deepEqual(env.apiCalls[0].body.dimensions, []);
});

test("runReport rejects disallowed input before any API call", async () => {
  const env = createEnv();
  const base = { property: "acme-site", from: "2026-11-01", to: "2026-11-30", metrics: ["sessions"] };
  await assert.rejects(runReport(env.ctx, { ...base, property: "999" }), /not allowed/);
  await assert.rejects(runReport(env.ctx, { ...base, metrics: ["bounceRate"] }), /metric "bounceRate" is not allowed/);
  await assert.rejects(runReport(env.ctx, { ...base, dimensions: ["userEmail"] }), /dimension "userEmail" is not allowed/);
  await assert.rejects(runReport(env.ctx, { ...base, dimensions: ["date", "month", "country", "pagePath", "landingPage"] }), /At most 4 dimensions/);
  await assert.rejects(runReport(env.ctx, { ...base, from: "yesterday" }), /from must be an ISO date/);
  await assert.rejects(runReport(env.ctx, { ...base, limit: -3 }), /limit must be/);
  assert.equal(env.apiCalls.length, 0);
});

test("fetchReportRows paginates up to the page cap and flags truncation", async () => {
  const total = PAGE_SIZE * 10;
  const env = createEnv({
    api: async (call) => {
      const rows = Array.from({ length: call.body.limit }, (_, index) => [[`p${call.body.offset + index}`], [1]]);
      return reportRows(rows, { rowCount: total });
    },
  });
  const result = await fetchReportRows(env.client, "111111111", {
    from: "2026-11-01",
    to: "2026-11-02",
    metrics: ["sessions"],
    dimensions: ["pagePath"],
    limit: MAX_ROW_LIMIT,
  });
  assert.equal(env.apiCalls.length, MAX_PAGES);
  assert.deepEqual(env.apiCalls.map((call) => call.body.offset), [0, PAGE_SIZE, PAGE_SIZE * 2, PAGE_SIZE * 3]);
  assert.equal(result.rows.length, PAGE_SIZE * MAX_PAGES);
  assert.equal(result.total, total);
  assert.equal(result.truncated, true);
  assert.match(result.notes[0], /Results truncated at 10000 of 25000 rows/);
});

test("fetchReportRows stops when a page is short and honours a small limit", async () => {
  const env = createEnv({ api: async () => reportRows([[["a"], [1]], [["b"], [2]]], { rowCount: 2 }) });
  const result = await fetchReportRows(env.client, "111111111", {
    from: "2026-11-01",
    to: "2026-11-02",
    metrics: ["sessions"],
    dimensions: ["pagePath"],
    limit: 5,
  });
  assert.equal(env.apiCalls.length, 1);
  assert.equal(env.apiCalls[0].body.limit, 5);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.notes, []);
});

test("fetchReportRows surfaces sampling and other-row notes and tolerates a missing row count", async () => {
  const env = createEnv({
    api: async () => ({
      rows: [{ dimensionValues: [{ value: "x" }], metricValues: [{ value: "3" }] }],
      metadata: { dataLossFromOtherRow: true, samplingMetadatas: [{ samplesReadCount: "1" }] },
    }),
  });
  const result = await fetchReportRows(env.client, "111111111", {
    from: "2026-11-01",
    to: "2026-11-02",
    metrics: ["sessions"],
    dimensions: ["pagePath"],
    limit: 10,
  });
  assert.equal(result.total, 1);
  assert.equal(result.notes.length, 2);
  assert.match(result.notes[0], /\(other\) row/);
  assert.match(result.notes[1], /sampled/);
});

test("fetchReportRows handles a report without rows", async () => {
  const env = createEnv({ api: async () => ({}) });
  const result = await fetchReportRows(env.client, "111111111", {
    from: "2026-11-01",
    to: "2026-11-02",
    metrics: ["sessions"],
    dimensions: [],
    limit: 10,
  });
  assert.deepEqual(result.rows, []);
  assert.equal(result.total, 0);
  assert.equal(result.truncated, false);
});

test("fetchReportRows fills blanks when the API omits values", async () => {
  const env = createEnv({ api: async () => ({ rows: [{}], rowCount: 1 }) });
  const result = await fetchReportRows(env.client, "111111111", {
    from: "2026-11-01",
    to: "2026-11-02",
    metrics: ["sessions"],
    dimensions: ["pagePath"],
    limit: 10,
  });
  assert.deepEqual(result.rows, [{ dimensions: [""], metrics: [null] }]);
});

test("fetchReportRows trims an oversized batch to the requested limit and flags truncation", async () => {
  const env = createEnv({
    api: async () => reportRows(Array.from({ length: 8 }, (_, index) => [[`p${index}`], [index]]), { rowCount: 8 }),
  });
  const result = await fetchReportRows(env.client, "111111111", {
    from: "2026-11-01",
    to: "2026-11-02",
    metrics: ["sessions"],
    dimensions: ["pagePath"],
    limit: 5,
  });
  assert.equal(env.apiCalls.length, 1);
  assert.deepEqual(result.rows.map((row) => row.dimensions[0]), ["p0", "p1", "p2", "p3", "p4"]);
  assert.equal(result.total, 8);
  assert.equal(result.truncated, true);
  assert.match(result.notes[0], /Results truncated at 5 of 8 rows/);
});

test("runReport never returns more rows than limit", async () => {
  const env = createEnv({
    api: async () => reportRows(Array.from({ length: 6 }, (_, index) => [[`p${index}`], [1]]), { rowCount: 6 }),
  });
  const result = await runReport(env.ctx, { property: "acme-site", from: "2026-11-01", to: "2026-11-02", metrics: ["sessions"], dimensions: ["pagePath"], limit: 2 });
  assert.equal(result.returnedRows, 2);
  assert.equal(result.rows.length, 2);
  assert.equal(result.totalRows, 6);
  assert.equal(result.truncated, true);
});
