import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, parseHosts, parseR2Buckets } from "../src/config.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { registerTools } from "../src/tools.js";
import { ratioOf, sumNullable } from "../src/util.js";
import { countOf, dayOfInstant, isBadNumber, parseInstant, priceOf } from "../src/validate.js";
import {
  accountGql,
  ALL_FEATURES,
  assertSnapshotShape,
  bandwidthRow,
  dayRow,
  featureRoute,
  hostRow,
  makeContext as baseMakeContext,
  makeFakeServer,
  NOW,
  opsRow,
  parseText,
  securityRow,
  storageRow,
  ZONE_A,
} from "./helpers.js";

const ONE_ZONE = [{ zoneTag: ZONE_A, project: "alpha" }];

function makeContext(route, options = {}) {
  return baseMakeContext(route, {
    ...options,
    features: { ...ALL_FEATURES, r2: options.accountId !== undefined && options.accountId !== null, ...options.features },
  });
}

function find(snapshot, metric, dims = {}) {
  return snapshot.series.find((item) => item.metric === metric && Object.entries(dims).every(([key, value]) => item.dimensions[key] === value));
}

function pointsByFrom(series) {
  return new Map(series.points.map((point) => [point.from, point]));
}

const LIMIT = 10000;
const RANGE = { from: "2026-11-01", to: "2026-11-18" };

function spanDays(call) {
  return (Date.parse(call.body.variables.to) - Date.parse(call.body.variables.from)) / 86400000;
}

function dayOfCall(call) {
  return call.body.variables.from.slice(0, 10);
}

function filler(length, make) {
  return Array.from({ length }, make);
}

function novemberStorage() {
  return Array.from({ length: 18 }, (_, index) => `2026-11-${String(index + 1).padStart(2, "0")}T00:00:00Z`).flatMap((day) => [
    storageRow(day, "media", 1e9),
    storageRow(day, "logs", 1e9),
  ]);
}

function r2Context(data) {
  return makeContext(featureRoute({ r2Storage: novemberStorage(), r2Operations: [], r2Bandwidth: [], ...data }), {
    zones: ONE_ZONE,
    accountId: "acc1",
    r2Buckets: parseR2Buckets("media:alpha,logs:alpha"),
  });
}

test("a bucket absent from capped R2 operations or bandwidth rows is unknown, not zero", async () => {
  const ops = (call) => {
    const day = dayOfCall(call);
    return accountGql(spanDays(call) > 1 || day === "2026-11-10" ? filler(LIMIT, () => opsRow(`${day}T00:00:00Z`, "media", "GetObject", 1)) : []);
  };
  const bandwidth = (call) => {
    const day = dayOfCall(call);
    return accountGql(spanDays(call) > 1 || day === "2026-11-10" ? filler(LIMIT, () => bandwidthRow(`${day}T00:00:00Z`, "media", 1)) : []);
  };
  const snapshot = await collectSourceSnapshot(r2Context({ r2Operations: ops, r2Bandwidth: bandwidth }), RANGE, NOW);
  assertSnapshotShape(snapshot);
  for (const metric of ["r2_class_b_ops", "r2_bytes_downloaded"]) {
    const media = pointsByFrom(find(snapshot, metric, { bucket: "media" }));
    const logs = pointsByFrom(find(snapshot, metric, { bucket: "logs" }));
    assert.deepEqual([media.get("2026-11-10").value, media.get("2026-11-10").completeness], [LIMIT, "partial"]);
    assert.deepEqual([logs.get("2026-11-10").value, logs.get("2026-11-10").completeness], [null, "unknown"]);
    assert.deepEqual([logs.get("2026-11-11").value, logs.get("2026-11-11").completeness], [0, "complete"]);
  }
});

test("strict ISO parsing accepts only full date-times with Z or an offset, or a plain day", () => {
  assert.equal(parseInstant("2027-02-01T00:00:00Z"), Date.UTC(2027, 1, 1));
  assert.equal(parseInstant("2027-02-01"), Date.UTC(2027, 1, 1));
  assert.equal(parseInstant("2027-02-01T02:00:00+02:00"), Date.UTC(2027, 1, 1));
  assert.equal(parseInstant("2027-01-31T21:30:00-02:30"), Date.UTC(2027, 1, 1));
  assert.equal(parseInstant("2027-02-01T00:00:00.5Z"), Date.UTC(2027, 1, 1, 0, 0, 0, 500));
  assert.equal(parseInstant("2028-02-29T00:00:00Z"), Date.UTC(2028, 1, 29));
  for (const bad of [
    "2027-02-29T00:00:00Z",
    "2027-02-01T00:00:00",
    "2027-02-01T24:00:00Z",
    "2027-02-01T00:60:00Z",
    "2027-02-01T00:00:60Z",
    "2027-02-01T00:00:00+24:00",
    "2027-02-01T00:00:00+01:60",
    "2027-13-01",
    "2027-00-10",
    "2027-04-31",
    "1969-12-31",
    "2027-02-01t00:00:00z",
    "Feb 1 2027",
    "2027/02/01",
    "12/31/2027",
    " 2027-02-01",
    "2027-02-01T00:00:00Z ",
    "",
    null,
    undefined,
    1800000000000,
    {},
  ]) {
    assert.equal(parseInstant(bad), null, String(bad));
  }
  assert.equal(dayOfInstant("2026-11-17"), "2026-11-17");
  assert.equal(dayOfInstant("2026-11-17T23:30:00-02:00"), "2026-11-18");
  assert.equal(dayOfInstant("2026-11-17T00:30:00+02:00"), "2026-11-16");
  assert.equal(dayOfInstant("2026-11-17T12:00:00"), null);
});

test("numeric guards reject negative, non-finite, non-number and out of range values", () => {
  assert.equal(countOf(0), 0);
  assert.equal(countOf(5), 5);
  for (const bad of [-1, NaN, Infinity, "5", null, undefined, {}]) assert.equal(countOf(bad), null);
  assert.equal(isBadNumber(undefined), false);
  assert.equal(isBadNumber(null), false);
  assert.equal(isBadNumber(5), false);
  assert.equal(isBadNumber(-5), true);
  assert.equal(isBadNumber("5"), true);
  assert.equal(priceOf(0), 0);
  assert.equal(priceOf(999999.99), 999999.99);
  for (const bad of [1e6, 5e6, -0.01, NaN, Infinity, "10", null]) assert.equal(priceOf(bad), null);
  assert.equal(sumNullable([1e308, 1e308]), null);
  assert.equal(sumNullable([1e308, 1]), 1e308);
  assert.equal(ratioOf(2, 1), null);
  assert.equal(ratioOf(-1, 2), null);
  assert.equal(ratioOf(1, 2), 0.5);
  assert.equal(ratioOf(1, 1), 1);
  assert.equal(ratioOf(1e308, 1e-308), null);
});

test("lenient or malformed dates in token, certificate and subscription payloads are unknown", async () => {
  const lenient = ["Feb 1 2027", "2027/02/01", "2027-02-01T00:00:00", 1800000000000, "12/31/2027"];
  for (const value of lenient) {
    const ctx = makeContext(
      featureRoute({
        verify: { status: "active", expires_on: value },
        packs: [{ type: "universal", status: "active", certificates: [{ expires_on: value }] }],
        subscription: { price: 10, currency: "USD", frequency: "monthly", current_period_end: value },
        accountSubscriptions: [{ price: 10, currency: "USD", frequency: "monthly", state: "paid", current_period_end: value }],
      }),
      { zones: ONE_ZONE, accountId: "acc1" }
    );
    const health = await collectSourceHealth(ctx, NOW);
    assert.equal(health.credential.expiresAt, null, String(value));
    assert.equal(health.credential.state, "valid");
    assert.equal(health.details[`ssl.${ZONE_A}.soonestDaysToExpiry`], null);
    const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
    assert.equal(find(snapshot, "ssl_cert_days_to_expiry", { cert_type: "unknown" }).points[0].value, null);
    assert.equal(find(snapshot, "cf_subscription_days_to_renewal", { zone: ZONE_A }).points[0].value, null);
    assert.equal(find(snapshot, "cf_account_subscription_days_to_renewal").points[0].value, null);
  }
});

test("strict dates are accepted and days are computed in UTC", async () => {
  const ctx = makeContext(
    featureRoute({
      verify: { status: "active", expires_on: "2026-11-25" },
      packs: [{ type: "universal", status: "active", certificates: [{ expires_on: "2027-01-05T02:00:00+02:00" }] }],
      subscription: { price: 12, currency: "USD", frequency: "monthly", current_period_end: "2026-12-18T14:00:00+02:00" },
    }),
    { zones: ONE_ZONE }
  );
  const health = await collectSourceHealth(ctx, NOW);
  assert.deepEqual(health.credential, { state: "expiring", expiresAt: "2026-11-25T00:00:00.000Z" });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(find(snapshot, "ssl_cert_days_to_expiry", { cert_type: "universal" }).points[0].value, 47);
  assert.equal(find(snapshot, "cf_subscription_days_to_renewal", { zone: ZONE_A }).points[0].value, 30);
});

test("a sum that overflows is null and unknown instead of Infinity", async () => {
  const rows = [hostRow("2026-11-17", "app.example.net", 200, 1.7e308), hostRow("2026-11-17", "app.example.net", 200, 1.7e308)];
  const traffic = [
    { dimensions: { date: "2026-11-16" }, sum: { requests: 1.7e308, cachedRequests: 1, pageViews: 1, bytes: 1, threats: 1 }, uniq: { uniques: 1 } },
    { dimensions: { date: "2026-11-17" }, sum: { requests: 1.7e308, cachedRequests: 1, pageViews: 1, bytes: 1, threats: 1 }, uniq: { uniques: 1 } },
  ];
  const ctx = makeContext(featureRoute({ hostRows: rows, traffic }), { zones: ONE_ZONE, hosts: parseHosts("app.example.net:alpha") });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-17" }, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(find(snapshot, "requests").points[0].value, null);
  assert.equal(find(snapshot, "requests").points[0].completeness, "unknown");
  assert.equal(find(snapshot, "cached_requests").points[0].value, 2);
  assert.equal(pointsByFrom(find(snapshot, "host_requests", { host: "app.example.net" })).get("2026-11-17").value, null);
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
  const output = parseText(await server.call("zone_traffic", { zone: ZONE_A, from: "2026-11-16", to: "2026-11-17" }));
  assert.equal(output.totals.requests, null);
  assert.equal(output.totals.cachedRequests, 2);
});

test("negative or non numeric counts make the value unknown and are counted", async () => {
  const hostRows = [hostRow("2026-11-17", "app.example.net", 200, -5), hostRow("2026-11-17", "other.example.net", 200, 4, { sum: { edgeResponseBytes: "9", visits: 1 } })];
  const traffic = [{ dimensions: { date: "2026-11-17" }, sum: { requests: -1, cachedRequests: 2, pageViews: 1, bytes: 1, threats: 1 }, uniq: { uniques: 1 } }, dayRow("2026-11-16")];
  const securityRows = [securityRow("2026-11-17", "block", "waf", -3), securityRow("2026-11-17", "log", "waf", 2)];
  const r2Data = {
    r2Storage: [storageRow("2026-11-17T00:00:00Z", "media", -1e9), storageRow("2026-11-16T00:00:00Z", "media", 1e9)],
    r2Operations: [opsRow("2026-11-17T00:00:00Z", "media", "GetObject", -2)],
    r2Bandwidth: [bandwidthRow("2026-11-17T00:00:00Z", "media", -1)],
  };
  const ctx = makeContext(featureRoute({ hostRows, traffic, securityRows, ...r2Data }), {
    zones: ONE_ZONE,
    accountId: "acc1",
    hosts: parseHosts("app.example.net:alpha"),
    r2Buckets: parseR2Buckets("media:alpha"),
  });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-17" }, NOW);
  assertSnapshotShape(snapshot);
  const point = (metric, dims, day) => pointsByFrom(find(snapshot, metric, dims)).get(day);
  assert.deepEqual([point("host_requests", { host: "app.example.net" }, "2026-11-17").value, point("host_requests", { host: "app.example.net" }, "2026-11-17").completeness], [null, "unknown"]);
  assert.equal(point("host_bytes", { host: "other.example.net" }, "2026-11-17").value, null);
  assert.equal(point("host_requests", { host: "other.example.net" }, "2026-11-17").value, 4);
  assert.equal(find(snapshot, "requests").points[0].value, null);
  assert.equal(point("security_events", { action: "block" }, "2026-11-17").value, null);
  assert.equal(point("security_events", { action: "log" }, "2026-11-17").value, 2);
  assert.equal(point("r2_storage_bytes", { bucket: "media" }, "2026-11-17").value, null);
  assert.equal(point("r2_class_b_ops", { bucket: "media" }, "2026-11-17").value, null);
  assert.equal(point("r2_bytes_downloaded", { bucket: "media" }, "2026-11-17").value, null);
  for (const expected of [/analytics rows with unreadable numbers/, /host rows with unreadable numbers/, /security rows with unreadable numbers/, /r2: 3 rows with unreadable numbers/]) {
    assert.ok(snapshot.notes.some((note) => expected.test(note)), String(expected));
  }
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
  const range = { zone: ZONE_A, from: "2026-11-16", to: "2026-11-17" };
  assert.ok(parseText(await server.call("zone_traffic", range)).notes.some((note) => /unreadable numbers/.test(note)));
  assert.ok(parseText(await server.call("host_traffic", range)).notes.some((note) => /unreadable numbers/.test(note)));
  assert.equal(parseText(await server.call("security_events", range)).unreadableRows, 1);
  assert.equal(parseText(await server.call("r2_usage", { from: range.from, to: range.to })).unreadableRows, 3);
});

test("a cache ratio outside zero and one is unknown", async () => {
  const traffic = [{ dimensions: { date: "2026-11-17" }, sum: { requests: 10, cachedRequests: 50, pageViews: 1, bytes: 1, threats: 0 }, uniq: { uniques: 1 } }];
  const snapshot = await collectSourceSnapshot(makeContext(featureRoute({ traffic }), { zones: ONE_ZONE }), RANGE, NOW);
  assert.equal(find(snapshot, "cache_hit_ratio").points[0].value, null);
  assert.equal(find(snapshot, "requests").points[0].value, 10);
});

test("prices must be finite, non negative and below one million", async () => {
  const price = async (value) => {
    const ctx = makeContext(featureRoute({ subscription: { price: value, currency: "USD", frequency: "monthly" } }), { zones: ONE_ZONE });
    return collectSourceSnapshot(ctx, RANGE, NOW);
  };
  for (const bad of [1e6, 5e6, -3, "12"]) {
    const snapshot = await price(bad);
    assert.equal(find(snapshot, "cf_plan_price_usd").points[0].value, null, String(bad));
    assert.ok(snapshot.notes.some((note) => /subscription price out of range, reported as unknown/.test(note)));
  }
  assert.equal(find(await price(999999.5), "cf_plan_price_usd").points[0].value, 999999.5);
  assert.equal(find(await price(0), "cf_plan_price_usd").points[0].value, 0);
  const accountSnapshot = await collectSourceSnapshot(
    makeContext(featureRoute({ accountSubscriptions: [{ price: 5e6, currency: "USD", frequency: "monthly" }] }), { zones: ONE_ZONE, accountId: "acc1" }),
    RANGE,
    NOW
  );
  assert.equal(find(accountSnapshot, "cf_account_subscriptions_price_usd").points[0].value, null);
});

test("an account id alone no longer enables R2 and CLOUDFLARE_FEATURES=r2 does", async () => {
  const config = loadConfig({ CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_ZONES: "aaa:alpha", CLOUDFLARE_ACCOUNT_ID: "acc1" });
  assert.equal(config.features.r2, false);
  assert.equal(loadConfig({ CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_ZONES: "aaa:alpha", CLOUDFLARE_ACCOUNT_ID: "acc1", CLOUDFLARE_FEATURES: "r2" }).features.r2, true);
  const bare = baseMakeContext(featureRoute(), { zones: ONE_ZONE, accountId: "acc1" });
  const snapshot = await collectSourceSnapshot(bare, RANGE, NOW);
  assert.deepEqual(bare.calls.map((call) => call.path), ["/graphql"]);
  assert.ok(!snapshot.series.some((item) => item.metric.startsWith("r2_")));
  const health = await collectSourceHealth(bare, NOW);
  assert.deepEqual(bare.calls.slice(1).map((call) => call.path), ["/accounts/acc1/tokens/verify", `/zones/${ZONE_A}`, "/graphql"]);
  assert.equal(health.details["feature.r2"], "off: add r2 to CLOUDFLARE_FEATURES (needs CLOUDFLARE_ACCOUNT_ID)");
  const on = baseMakeContext(featureRoute(), { zones: ONE_ZONE, accountId: "acc1", features: { r2: true } });
  assert.equal((await collectSourceHealth(on, NOW)).details["feature.r2"], "on");
  const server = makeFakeServer();
  registerTools(server, { client: bare.client, config: bare.config, now: () => NOW });
  const refused = await server.call("r2_usage", RANGE);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /r2 is disabled: add r2 to CLOUDFLARE_FEATURES/);
});
