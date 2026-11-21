import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHosts, parseR2Buckets } from "../src/config.js";
import { collectSourceSnapshot } from "../src/source.js";
import {
  ACCOUNT,
  accountGql,
  assertSnapshotShape,
  bandwidthRow,
  cacheRow,
  featureRoute,
  hostRow,
  makeContext as baseMakeContext,
  ALL_FEATURES,
  NOW,
  opsRow,
  restFail,
  storageRow,
  ZONE_A,
} from "./helpers.js";

function makeContext(route, options = {}) {
  return baseMakeContext(route, { ...options, features: { ...ALL_FEATURES, r2: options.accountId !== undefined && options.accountId !== null, ...options.features } });
}

const LIMIT = 10000;
const ONE_ZONE = [{ zoneTag: ZONE_A, project: "alpha" }];

function find(snapshot, metric, dims = {}) {
  return snapshot.series.find(
    (item) => item.metric === metric && Object.entries(dims).every(([key, value]) => item.dimensions[key] === value)
  );
}

function pointsByFrom(series) {
  return new Map(series.points.map((point) => [point.from, point]));
}

function r2Context(data = {}, options = {}) {
  return makeContext(featureRoute(data), {
    zones: ONE_ZONE,
    accountId: ACCOUNT,
    r2Buckets: parseR2Buckets("media:alpha"),
    ...options,
  });
}

function hostContext(data = {}) {
  return makeContext(featureRoute(data), { zones: ONE_ZONE, hosts: parseHosts("app.example.net:alpha") });
}

function spanDays(call) {
  const { from, to } = call.body.variables;
  return (Date.parse(to) - Date.parse(from)) / 86400000;
}

function dayOf(call) {
  return call.body.variables.from.slice(0, 10);
}

function full(length, make) {
  return Array.from({ length }, make);
}

test("an R2 dataset answering exactly the row limit is split by day instead of trusted", async () => {
  const route = (call) =>
    spanDays(call) > 1
      ? accountGql(full(LIMIT, () => storageRow("2026-11-01T00:00:00Z", "media", 1)))
      : accountGql([storageRow(`${dayOf(call)}T00:00:00Z`, "media", 20e9, 100)]);
  const ctx = r2Context({ r2Storage: route, r2Operations: [], r2Bandwidth: [] });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const storageCalls = ctx.calls.filter((call) => call.body?.query?.includes("r2StorageAdaptiveGroups"));
  assert.equal(storageCalls.length, 1 + 18);
  assert.deepEqual(storageCalls.slice(1).map((call) => spanDays(call)), Array(18).fill(1));
  const storage = pointsByFrom(find(snapshot, "r2_storage_bytes", { bucket: "media" }));
  assert.equal(storage.get("2026-11-10").value, 20e9);
  assert.equal(storage.get("2026-11-10").completeness, "complete");
  assert.ok(!snapshot.notes.some((note) => /row limit/.test(note)));
});

test("an R2 dataset just under the row limit is trusted without splitting", async () => {
  const rows = full(LIMIT - 1, () => storageRow("2026-11-05T00:00:00Z", "media", 1));
  const ctx = r2Context({ r2Storage: rows, r2Operations: [], r2Bandwidth: [] });
  await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.equal(ctx.calls.filter((call) => call.body?.query?.includes("r2StorageAdaptiveGroups")).length, 1);
});

test("an R2 day that still answers exactly the row limit is unknown with a note, and so is the month estimate", async () => {
  const storageRoute = (call) => {
    const day = dayOf(call);
    if (spanDays(call) > 1 || day === "2026-10-10") return accountGql(full(LIMIT, () => storageRow(`${day}T00:00:00Z`, "media", 1e9)));
    return accountGql([storageRow(`${day}T00:00:00Z`, "media", 1e9)]);
  };
  const opsRoute = (call) => {
    const day = dayOf(call);
    if (spanDays(call) > 1 || day === "2026-10-12") return accountGql(full(LIMIT, () => opsRow(`${day}T00:00:00Z`, "media", "GetObject", 1)));
    return accountGql([]);
  };
  const ctx = r2Context({ r2Storage: storageRoute, r2Operations: opsRoute, r2Bandwidth: [] });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assertSnapshotShape(snapshot);
  const storage = pointsByFrom(find(snapshot, "r2_storage_bytes", { bucket: "media" }));
  assert.deepEqual([storage.get("2026-10-10").value, storage.get("2026-10-10").completeness], [null, "unknown"]);
  assert.equal(storage.get("2026-10-11").completeness, "complete");
  const classB = pointsByFrom(find(snapshot, "r2_class_b_ops", { bucket: "media" }));
  assert.deepEqual([classB.get("2026-10-12").value, classB.get("2026-10-12").completeness], [null, "unknown"]);
  for (const metric of ["r2_cost_estimate_usd", "r2_storage_gb_month"]) {
    const [month] = find(snapshot, metric, { bucket: "media" }).points;
    assert.deepEqual([month.value, month.completeness], [null, "unknown"]);
  }
  assert.ok(snapshot.notes.some((note) => /r2: storage 2026-10 reached the row limit on 1 days, those values and any monthly aggregate including them are unknown/.test(note)));
  assert.ok(snapshot.notes.some((note) => /r2: operations 2026-10 reached the row limit on 1 days/.test(note)));
});

test("a bandwidth dataset at the row limit makes the transfer values of that day unknown", async () => {
  const bandwidth = (call) => {
    const day = dayOf(call);
    if (spanDays(call) > 1 || day === "2026-11-10") return accountGql(full(LIMIT, () => bandwidthRow(`${day}T00:00:00Z`, "media", 1)));
    return accountGql([]);
  };
  const snapshot = await collectSourceSnapshot(r2Context({ r2Bandwidth: bandwidth }), { from: "2026-11-09", to: "2026-11-12" }, NOW);
  const downloaded = pointsByFrom(find(snapshot, "r2_bytes_downloaded", { bucket: "media" }));
  assert.deepEqual([downloaded.get("2026-11-10").value, downloaded.get("2026-11-10").completeness], [null, "unknown"]);
  assert.equal(downloaded.get("2026-11-11").completeness, "complete");
});

test("only the top 10 unmapped hosts keep their host dimension, the rest are aggregated", async () => {
  const names = Array.from({ length: 12 }, (_, index) => `u${String(index + 1).padStart(2, "0")}.example.net`);
  const rows = [
    hostRow("2026-11-16", "app.example.net", 200, 500),
    ...names.map((host, index) => hostRow("2026-11-16", host, 200, index + 1)),
    hostRow("2026-11-17", "u01.example.net", 200, 1),
  ];
  const cache = [cacheRow("2026-11-16", "u01.example.net", "hit", 1), cacheRow("2026-11-16", "u02.example.net", "miss", 2)];
  const snapshot = await collectSourceSnapshot(hostContext({ hostRows: rows, cacheRows: cache }), { from: "2026-11-16", to: "2026-11-17" }, NOW);
  const hosts = new Set(snapshot.series.filter((item) => item.metric === "host_requests").map((item) => item.dimensions.host));
  assert.equal(hosts.size, 12);
  assert.ok(hosts.has("(other unmapped)") && hosts.has("app.example.net") && hosts.has("u12.example.net") && hosts.has("u03.example.net"));
  assert.ok(!hosts.has("u01.example.net") && !hosts.has("u02.example.net"));
  const other = find(snapshot, "host_requests", { host: "(other unmapped)" });
  assert.equal(other.dimensions.project, "unmapped");
  assert.equal(pointsByFrom(other).get("2026-11-16").value, 3);
  assert.equal(pointsByFrom(other).get("2026-11-17").value, 1);
  assert.equal(pointsByFrom(find(snapshot, "host_cache_hit_ratio", { host: "(other unmapped)" })).get("2026-11-16").value, 1 / 3);
  assert.equal(find(snapshot, "host_requests", { host: "app.example.net" }).dimensions.project, "alpha");
  const note = snapshot.notes.find((item) => /hosts without a CLOUDFLARE_HOSTS mapping/.test(item));
  assert.match(note, /12 hosts/);
  assert.ok(!/u\d\d\.example/.test(note));
});

test("a failing or out of retention security and host dataset leave unknown placeholder series", async () => {
  const denied = hostContext({
    hostRows: () => restFail(403, "no", 10000),
    securityRows: () => restFail(403, "no", 10000),
  });
  const snapshot = await collectSourceSnapshot(denied, { from: "2026-11-16", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const hostSeries = snapshot.series.filter((item) => item.metric.startsWith("host_"));
  assert.equal(hostSeries.length, 10);
  assert.deepEqual(hostSeries[0].dimensions, { project: "alpha", zone: ZONE_A, host: "unknown" });
  assert.ok(hostSeries.every((item) => item.points.length === 3 && item.points.every((point) => point.value === null && point.completeness === "unknown")));
  const security = find(snapshot, "security_events", { action: "unknown" });
  assert.deepEqual(security.dimensions, { project: "alpha", zone: ZONE_A, action: "unknown", source: "unknown" });
  assert.ok(security.points.every((point) => point.value === null));
  const old = await collectSourceSnapshot(hostContext(), { from: "2026-08-01", to: "2026-08-31" }, NOW);
  const oldHost = find(old, "host_requests", { host: "unknown" });
  assert.deepEqual(oldHost.points, [{ from: "2026-08-01", to: "2026-08-31", value: null, completeness: "unknown" }]);
  assert.deepEqual(find(old, "security_events", { action: "unknown" }).points, oldHost.points);
});
