import { test } from "node:test";
import assert from "node:assert/strict";
import { zonedDayEnd, zonedDayStart } from "../src/dates.js";
import { collectSourceSnapshot } from "../src/source.js";
import { createEnv, reportRows } from "./helpers.js";

const ONE = [{ id: "111111111", project: "acme-site" }];
const BASE_ROWS = [
  [["202610"], [110, 210, 55, 6, 160, 420, 0.6, 95]],
  [["202611"], [30, 60, 10, 1, 40, 100, 0.4, 80]],
];

function find(snapshot, metric, dimensions) {
  return snapshot.series.find((series) => series.metric === metric && JSON.stringify(series.dimensions) === JSON.stringify(dimensions));
}

test("a truncated breakdown report turns its complete points partial and keeps the note", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { snapshotDimensions: ["device"] },
    api: async (call) =>
      call.body.dimensions.length === 1
        ? reportRows(BASE_ROWS)
        : reportRows([[["202610", "mobile"], [5]]], { rowCount: 90000 }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.deepEqual(find(snapshot, "sessions", { project: "acme-site", device: "mobile" }).points.map((point) => point.completeness), ["partial"]);
  assert.deepEqual(find(snapshot, "sessions", { project: "acme-site" }).points.map((point) => point.completeness), ["complete"]);
  assert.ok(snapshot.notes.some((note) => /devices: Results truncated/.test(note)));
});

test("a truncated base report turns the base points partial", async () => {
  const env = createEnv({ properties: ONE, api: async () => reportRows(BASE_ROWS, { rowCount: 90000 }) });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.deepEqual(find(snapshot, "sessions", { project: "acme-site" }).points.map((point) => point.completeness), ["partial"]);
});

test("zonedDayStart and zonedDayEnd give the UTC instants of local midnight, across offsets and DST", () => {
  assert.equal(zonedDayStart("2026-09-01", "UTC").toISOString(), "2026-09-01T00:00:00.000Z");
  assert.equal(zonedDayEnd("2026-11-18", "UTC").toISOString(), "2026-11-18T23:59:59.000Z");
  assert.equal(zonedDayStart("2026-09-01", "America/Sao_Paulo").toISOString(), "2026-09-01T03:00:00.000Z");
  assert.equal(zonedDayEnd("2026-11-18", "America/Sao_Paulo").toISOString(), "2026-11-19T02:59:59.000Z");
  assert.equal(zonedDayStart("2026-09-01", "Pacific/Auckland").toISOString(), "2026-08-31T12:00:00.000Z");
  assert.equal(zonedDayEnd("2026-11-18", "Pacific/Auckland").toISOString(), "2026-11-18T10:59:59.000Z");
  assert.equal(zonedDayStart("2026-03-08", "America/New_York").toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(zonedDayStart("2026-03-09", "America/New_York").toISOString(), "2026-03-09T04:00:00.000Z");
  assert.equal(zonedDayEnd("2026-03-08", "America/New_York").toISOString(), "2026-03-09T03:59:59.000Z");
  assert.equal(zonedDayStart("2026-11-01", "America/New_York").toISOString(), "2026-11-01T04:00:00.000Z");
  assert.equal(zonedDayStart("2026-11-02", "America/New_York").toISOString(), "2026-11-02T05:00:00.000Z");
});

test("the snapshot period is bounded by local midnight in GA4_TIMEZONE, in UTC instants", async () => {
  const utc = createEnv({ properties: ONE, api: async () => reportRows(BASE_ROWS) });
  assert.deepEqual((await collectSourceSnapshot(utc.ctx, { from: "2026-10-01", to: "2026-11-18" })).period, {
    from: "2026-10-01T00:00:00.000Z",
    to: "2026-11-18T23:59:59.000Z",
  });
  const sp = createEnv({ properties: ONE, timezone: "America/Sao_Paulo", api: async () => reportRows(BASE_ROWS) });
  assert.deepEqual((await collectSourceSnapshot(sp.ctx, { from: "2026-10-01", to: "2026-11-18" })).period, {
    from: "2026-10-01T03:00:00.000Z",
    to: "2026-11-19T02:59:59.000Z",
  });
  const auckland = createEnv({ properties: ONE, timezone: "Pacific/Auckland", api: async () => reportRows(BASE_ROWS) });
  const snapshot = await collectSourceSnapshot(auckland.ctx, { from: "2026-10-01", to: "2026-11-18" });
  assert.deepEqual(snapshot.period, { from: "2026-09-30T11:00:00.000Z", to: "2026-11-18T10:59:59.000Z" });
});
