import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchTraffic, fetchZone, sumDays, TRAFFIC_QUERY } from "../src/cloudflare.js";
import { dayRow, gqlRows, json, makeContext, restFail, restOk, TOKEN, ZONE_A } from "./helpers.js";

test("the traffic query is a read-only query selecting the documented fields", () => {
  assert.match(TRAFFIC_QUERY, /^query /);
  assert.ok(!/mutation/i.test(TRAFFIC_QUERY));
  for (const field of ["requests", "cachedRequests", "pageViews", "bytes", "threats", "uniques", "httpRequests1dGroups"]) {
    assert.ok(TRAFFIC_QUERY.includes(field), field);
  }
});

test("fetchZone returns name, status and plan and tolerates missing fields", async () => {
  const full = makeContext(() => restOk({ name: "example.test", status: "active", plan: { name: "Pro" } }));
  assert.deepEqual(await fetchZone(full.client, ZONE_A), {
    zoneTag: ZONE_A,
    name: "example.test",
    status: "active",
    plan: "Pro",
  });
  const sparse = makeContext(() => restOk(null));
  assert.deepEqual(await fetchZone(sparse.client, ZONE_A), { zoneTag: ZONE_A, name: null, status: null, plan: null });
});

test("fetchTraffic queries one window per month and merges sorted daily rows", async () => {
  const { client, calls } = makeContext((call) => {
    const { from } = call.body.variables;
    if (from === "2026-10-15") return gqlRows([dayRow("2026-10-16", 2), dayRow("2026-10-15", 1)]);
    if (from === "2026-11-01") return gqlRows([dayRow("2026-11-01", 3)]);
    throw new Error(`unexpected ${from}`);
  });
  const result = await fetchTraffic(client, ZONE_A, "2026-10-15", "2026-11-18");
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((call) => [call.body.variables.from, call.body.variables.to]),
    [
      ["2026-10-15", "2026-10-31"],
      ["2026-11-01", "2026-11-18"],
    ]
  );
  assert.equal(calls[0].body.variables.zoneTag, ZONE_A);
  assert.deepEqual(result.days.map((day) => day.date), ["2026-10-15", "2026-10-16", "2026-11-01"]);
  assert.equal(result.days[0].requests, 100);
  assert.equal(result.days[0].uniques, 5);
  assert.equal(result.failed.length, 0);
  assert.deepEqual(result.loaded.map((window) => window.rowCount), [2, 1]);
});

test("fetchTraffic splits a 400 day range into month sized queries", async () => {
  const { client, calls } = makeContext(() => gqlRows([]));
  const result = await fetchTraffic(client, ZONE_A, "2025-10-15", "2026-11-18");
  assert.equal(result.windows.length, 14);
  assert.equal(calls.length, 14);
  for (const call of calls) {
    const span = (Date.parse(call.body.variables.to) - Date.parse(call.body.variables.from)) / 86400000 + 1;
    assert.ok(span <= 31);
  }
});

test("fetchTraffic records a failed window and keeps the others", async () => {
  const { client } = makeContext((call) =>
    call.body.variables.from === "2026-10-01" ? json({ data: null, errors: [{ message: "range too wide" }] }) : gqlRows([dayRow("2026-11-02")])
  );
  const result = await fetchTraffic(client, ZONE_A, "2026-10-01", "2026-11-18");
  assert.deepEqual(result.failed.map((window) => [window.key, window.message]), [["2026-10", "graphql error (1)"]]);
  assert.equal(result.days.length, 1);
});

test("fetchTraffic stops on an auth failure and marks the remaining windows failed", async () => {
  const { client, calls } = makeContext(() => restFail(403, `forbidden ${TOKEN}`, 10000));
  const result = await fetchTraffic(client, ZONE_A, "2026-09-01", "2026-11-18");
  assert.equal(calls.length, 1);
  assert.equal(result.failed.length, 3);
  assert.equal(result.loaded.length, 0);
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test("fetchTraffic fails the window when the analytics API returns no zone and skips rows without date", async () => {
  const noZone = makeContext(() => json({ data: { viewer: { zones: [] } }, errors: null }));
  const missing = await fetchTraffic(noZone.client, ZONE_A, "2026-11-01", "2026-11-18");
  assert.match(missing.failed[0].message, /unknown zone or token without access/);
  const odd = makeContext(() =>
    json({
      data: {
        viewer: {
          zones: [{ httpRequests1dGroups: [{ dimensions: {}, sum: {} }, { dimensions: { date: "2026-11-03" }, sum: {}, uniq: {} }] }],
        },
      },
    })
  );
  const result = await fetchTraffic(odd.client, ZONE_A, "2026-11-01", "2026-11-18");
  assert.equal(result.days.length, 1);
  assert.equal(result.days[0].requests, null);
  assert.equal(result.days[0].uniques, null);
  const noGroups = makeContext(() => json({ data: { viewer: { zones: [{}] } } }));
  const empty = await fetchTraffic(noGroups.client, ZONE_A, "2026-11-01", "2026-11-18");
  assert.equal(empty.loaded[0].rowCount, 0);
});

test("sumDays totals every metric", () => {
  const totals = sumDays([
    { requests: 1, cachedRequests: 2, pageViews: 3, uniques: 4, threats: 5, bytes: 6 },
    { requests: 10, cachedRequests: 20, pageViews: 30, uniques: 40, threats: 50, bytes: 60 },
  ]);
  assert.deepEqual(totals, { requests: 11, cachedRequests: 22, pageViews: 33, uniques: 44, threats: 55, bytes: 66 });
});
