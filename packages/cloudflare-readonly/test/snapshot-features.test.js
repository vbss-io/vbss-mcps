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
  json,
  makeContext as baseMakeContext,
  ALL_FEATURES,
  NOW,
  opsRow,
  restFail,
  restOk,
  securityRow,
  storageRow,
  TOKEN,
  ZONE_A,
} from "./helpers.js";

function makeContext(route, options = {}) {
  return baseMakeContext(route, { ...options, features: { ...ALL_FEATURES, r2: options.accountId !== undefined && options.accountId !== null, ...options.features } });
}

const ONE_ZONE = [{ zoneTag: ZONE_A, project: "alpha" }];

function find(snapshot, metric, dims = {}) {
  return snapshot.series.find(
    (item) => item.metric === metric && Object.entries(dims).every(([key, value]) => item.dimensions[key] === value)
  );
}

function pointsByFrom(series) {
  return new Map(series.points.map((point) => [point.from, point]));
}

const HOST_ROWS = [
  hostRow("2026-11-16", "app.example.net", 200, 90),
  hostRow("2026-11-16", "app.example.net", 404, 5),
  hostRow("2026-11-16", "app.example.net", 502, 3),
  hostRow("2026-11-16", "app.example.net", 521, 2),
  hostRow("2026-11-16", "other.example.net", 200, 10),
  hostRow("2026-11-17", "app.example.net", 200, 100),
];

const CACHE_ROWS = [cacheRow("2026-11-16", "app.example.net", "hit", 60), cacheRow("2026-11-16", "app.example.net", "miss", 40)];

function hostContext(data = {}, options = {}) {
  return makeContext(featureRoute({ hostRows: HOST_ROWS, cacheRows: CACHE_ROWS, ...data }), {
    zones: ONE_ZONE,
    hosts: parseHosts("app.example.net:alpha"),
    ...options,
  });
}

test("host traffic series carry requests, bytes, visits, status classes and ratios per host per day", async () => {
  const ctx = hostContext();
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const dims = { project: "alpha", zone: ZONE_A, host: "app.example.net" };
  const requests = find(snapshot, "host_requests", dims);
  assert.deepEqual(requests.dimensions, dims);
  assert.equal(requests.unit, "requests");
  assert.deepEqual(requests.points, [
    { from: "2026-11-16", to: "2026-11-16", value: 100, completeness: "complete" },
    { from: "2026-11-17", to: "2026-11-17", value: 100, completeness: "complete" },
    { from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" },
  ]);
  const day = (metric, from) => pointsByFrom(find(snapshot, metric, dims)).get(from).value;
  assert.equal(day("host_bytes", "2026-11-16"), 1000);
  assert.equal(day("host_visits", "2026-11-16"), 49);
  assert.equal(day("host_requests_4xx", "2026-11-16"), 5);
  assert.equal(day("host_requests_5xx", "2026-11-16"), 5);
  assert.equal(day("host_requests_52x", "2026-11-16"), 2);
  assert.equal(day("host_requests_4xx", "2026-11-17"), 0);
  assert.equal(day("host_ratio_4xx", "2026-11-16"), 0.05);
  assert.equal(day("host_ratio_5xx", "2026-11-16"), 0.05);
  assert.equal(day("host_ratio_52x", "2026-11-16"), 0.02);
  assert.equal(day("host_cache_hit_ratio", "2026-11-16"), 0.6);
  assert.equal(day("host_cache_hit_ratio", "2026-11-17"), null);
  assert.equal(find(snapshot, "host_ratio_5xx", dims).unit, "ratio");
});

test("hosts without a mapping stay in the snapshot under the unmapped project with a note", async () => {
  const snapshot = await collectSourceSnapshot(hostContext(), { from: "2026-11-16", to: "2026-11-17" }, NOW);
  const other = find(snapshot, "host_requests", { host: "other.example.net" });
  assert.equal(other.dimensions.project, "unmapped");
  assert.equal(pointsByFrom(other).get("2026-11-16").value, 10);
  assert.equal(pointsByFrom(other).get("2026-11-17").value, 0);
  assert.ok(snapshot.notes.some((note) => /1 hosts without a CLOUDFLARE_HOSTS mapping reported under project unmapped/.test(note)));
  assert.ok(!snapshot.notes.some((note) => /other\.example\.com/.test(note)));
  assert.ok(snapshot.notes.some((note) => /sampled httpRequestsAdaptiveGroups dataset/.test(note)));
});

test("host traffic is off without CLOUDFLARE_HOSTS and issues no adaptive query", async () => {
  const ctx = makeContext(featureRoute({ hostRows: HOST_ROWS }), { zones: ONE_ZONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-18" }, NOW);
  assert.ok(!snapshot.series.some((item) => item.metric.startsWith("host_")));
  assert.ok(!ctx.calls.some((call) => call.body?.query?.includes("clientRequestHTTPHost")));
});

test("host queries use the adaptive 30 day window and report older days as one unknown point", async () => {
  const ctx = hostContext();
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  const query = ctx.calls.find((call) => call.body?.query?.includes("clientRequestHTTPHost"));
  assert.equal(query.body.variables.from, "2026-10-20");
  assert.equal(query.body.variables.to, "2026-11-18");
  assert.match(query.body.query, /requestSource: "eyeball"/);
  const requests = find(snapshot, "host_requests", { host: "app.example.net" });
  assert.deepEqual(requests.points[0], { from: "2026-10-01", to: "2026-10-19", value: null, completeness: "unknown" });
  assert.ok(snapshot.notes.some((note) => /days before 2026-10-20 are unknown/.test(note)));
  assertSnapshotShape(snapshot);
});

test("a range fully outside the adaptive retention skips the adaptive queries with a note", async () => {
  const ctx = hostContext({}, { accountId: null });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-08-01", to: "2026-08-31" }, NOW);
  assert.ok(!ctx.calls.some((call) => /AdaptiveGroups/.test(call.body?.query ?? "")));
  assert.ok(snapshot.notes.some((note) => /host traffic range is outside the adaptive retention/.test(note)));
  assert.ok(snapshot.notes.some((note) => /security_events range is outside the adaptive retention/.test(note)));
});

test("empty host rows produce unknown placeholder series and a note instead of zeros", async () => {
  const ctx = hostContext({ hostRows: [], cacheRows: [] });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-18" }, NOW);
  const hostSeries = snapshot.series.filter((item) => item.metric.startsWith("host_"));
  assert.equal(hostSeries.length, 10);
  assert.ok(hostSeries.every((item) => item.dimensions.host === "unknown" && item.points.every((point) => point.value === null && point.completeness === "unknown")));
  assert.ok(snapshot.notes.some((note) => /no host traffic rows returned/.test(note)));
});

test("a host query failure is reported as a class only and never leaks the token", async () => {
  const ctx = hostContext({ hostRows: () => restFail(403, `denied ${TOKEN}`, 10000) });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /unavailable: permission denied \(httpRequestsAdaptiveGroups\)/.test(note)));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
  assert.ok(!snapshot.notes.some((note) => /denied cf-/.test(note)));
});

test("a failing cache query keeps the status series and marks the cache ratio unknown", async () => {
  const ctx = hostContext({ cacheRows: () => json({ data: null, errors: [{ message: "unknown field cacheStatus" }] }) });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-17" }, NOW);
  const ratio = find(snapshot, "host_cache_hit_ratio", { host: "app.example.net" });
  assert.ok(ratio.points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.equal(pointsByFrom(find(snapshot, "host_requests", { host: "app.example.net" })).get("2026-11-16").value, 100);
  assert.ok(snapshot.notes.some((note) => /host_cache_hit_ratio unavailable: dataset unavailable/.test(note)));
});

test("host rows with missing fields give unknown values and rows at the limit are unknown", async () => {
  const sparse = [
    { count: 10, dimensions: { date: "2026-11-16", clientRequestHTTPHost: "app.example.net" }, sum: {} },
    { count: 5, dimensions: { date: "2026-11-16", clientRequestHTTPHost: "app.example.net", edgeResponseStatus: 200 } },
    { dimensions: { date: "2026-11-16", clientRequestHTTPHost: "other.example.net", edgeResponseStatus: 200 } },
    { count: 3, dimensions: { clientRequestHTTPHost: "app.example.net", edgeResponseStatus: 200 } },
    { count: 1, dimensions: { date: "2026-11-16", edgeResponseStatus: 200 } },
  ];
  const ctx = hostContext({ hostRows: sparse, cacheRows: [{ dimensions: { date: "2026-11-16" }, count: 1 }, { count: 1, dimensions: {} }] });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-16" }, NOW);
  const day = (host, metric) => find(snapshot, metric, { host }).points[0];
  assert.equal(day("app.example.net", "host_requests").value, 15);
  assert.equal(day("app.example.net", "host_bytes").value, null);
  assert.equal(day("app.example.net", "host_requests_4xx").value, null);
  assert.equal(day("app.example.net", "host_ratio_5xx").value, null);
  assert.equal(day("other.example.net", "host_requests").value, null);
  assert.equal(day("(invalid host)", "host_requests").value, 1);
  assert.ok(snapshot.notes.some((note) => /1 host names failed validation and are grouped under \(invalid host\)/.test(note)));
  assert.ok(snapshot.notes.some((note) => /1 host rows with an invalid date were dropped/.test(note)));
  const many = Array.from({ length: 10000 }, () => hostRow("2026-11-16", "app.example.net", 200, 1));
  const full = await collectSourceSnapshot(hostContext({ hostRows: many }), { from: "2026-11-16", to: "2026-11-16" }, NOW);
  assert.deepEqual([find(full, "host_requests", { host: "app.example.net" }).points[0].value, find(full, "host_requests", { host: "app.example.net" }).points[0].completeness], [null, "unknown"]);
  assert.ok(full.notes.some((note) => /host traffic reached the row limit/.test(note)));
});

test("the zone level cache ratio is derived from the monthly sums and is unknown when an input is unknown", async () => {
  const ctx = makeContext(featureRoute(), { zones: ONE_ZONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  const ratio = find(snapshot, "cache_hit_ratio", { zone: ZONE_A });
  assert.equal(ratio.unit, "ratio");
  assert.equal(ratio.points[0].value, 180 / 300);
  assert.equal(ratio.points[0].completeness, "partial");
  const missing = makeContext(
    featureRoute({ traffic: [{ dimensions: { date: "2026-11-02" }, sum: { requests: 10 }, uniq: {} }] }),
    { zones: ONE_ZONE }
  );
  const unknown = await collectSourceSnapshot(missing, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.equal(find(unknown, "cache_hit_ratio").points[0].value, null);
  assert.equal(find(unknown, "requests").points[0].value, 10);
  assert.equal(find(unknown, "page_views").points[0].value, null);
  assert.equal(find(unknown, "page_views").points[0].completeness, "unknown");
  assertSnapshotShape(unknown);
});

test("security events are aggregated by action and source only", async () => {
  const rows = [
    securityRow("2026-11-16", "block", "waf", 7),
    securityRow("2026-11-16", "challenge", "waf", 2),
    securityRow("2026-11-17", "block", "waf", 3),
    securityRow("2026-11-17", "log", "firewallrules", 1),
    { count: 1, dimensions: { date: "2026-11-17", action: "bl ock?x=1", source: "1.2.3.4/32" }, clientIP: "1.2.3.4", userAgent: "UA" },
  ];
  const ctx = makeContext(featureRoute({ securityRows: rows }), { zones: ONE_ZONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const block = find(snapshot, "security_events", { action: "block", source: "waf" });
  assert.deepEqual(Object.keys(block.dimensions).sort(), ["action", "project", "source", "zone"]);
  assert.equal(block.unit, "events");
  assert.deepEqual(block.points.map((point) => [point.from, point.value, point.completeness]), [
    ["2026-11-16", 7, "complete"],
    ["2026-11-17", 3, "complete"],
    ["2026-11-18", null, "unknown"],
  ]);
  const challenge = find(snapshot, "security_events", { action: "challenge" });
  assert.equal(pointsByFrom(challenge).get("2026-11-17").value, 0);
  assert.ok(find(snapshot, "security_events", { action: "other", source: "other" }));
  const query = ctx.calls.find((call) => call.body?.query?.includes("firewallEventsAdaptiveGroups"));
  assert.ok(!/clientIP|userAgent|clientRequestQuery|firewallEventsAdaptive\s*\(/.test(query.body.query));
  const serialized = JSON.stringify(snapshot);
  assert.ok(!serialized.includes("UA") && !serialized.includes("clientIP"));
});

test("security events report an empty answer and a missing dataset without inventing zeros", async () => {
  const empty = await collectSourceSnapshot(makeContext(featureRoute(), { zones: ONE_ZONE }), { from: "2026-11-16", to: "2026-11-18" }, NOW);
  assert.ok(!empty.series.some((item) => item.metric === "security_events"));
  assert.ok(empty.notes.some((note) => /no security events returned/.test(note)));
  const unavailable = makeContext(
    featureRoute({ securityRows: () => json({ data: null, errors: [{ message: "unknown field firewallEventsAdaptiveGroups" }] }) }),
    { zones: ONE_ZONE }
  );
  const snapshot = await collectSourceSnapshot(unavailable, { from: "2026-11-16", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /security_events unavailable: dataset unavailable \(firewallEventsAdaptiveGroups\)/.test(note)));
  const many = Array.from({ length: 10000 }, () => securityRow("2026-11-16", "block", "waf", 1));
  const full = await collectSourceSnapshot(makeContext(featureRoute({ securityRows: many }), { zones: ONE_ZONE }), { from: "2026-11-16", to: "2026-11-16" }, NOW);
  assert.deepEqual([find(full, "security_events").points[0].value, find(full, "security_events").points[0].completeness], [null, "unknown"]);
  assert.ok(full.notes.some((note) => /security events reached the row limit/.test(note)));
});

const PACKS = [
  {
    type: "universal",
    status: "active",
    hosts: ["example.test", "*.example.test"],
    certificates: [
      { status: "active", expires_on: "2027-01-10T00:00:00Z" },
      { status: "active", expires_on: "2027-01-05T00:00:00Z" },
      { status: "expired", expires_on: "2026-01-01T00:00:00Z" },
      { status: "active", expires_on: "not a date" },
    ],
  },
  { type: "advanced", status: "pending_validation", certificates: [{ expires_on: "2026-12-01T00:00:00Z" }] },
  { type: "custom", certificates: [{ expires_on: "2027-03-01T00:00:00Z" }], hosts: "x" },
  { type: "empty", status: "active", certificates: [] },
  null,
];

test("edge certificate expiry yields one point-in-time series per certificate type", async () => {
  const ctx = makeContext(featureRoute({ packs: PACKS }), { zones: ONE_ZONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const universal = find(snapshot, "ssl_cert_days_to_expiry", { cert_type: "universal" });
  assert.deepEqual(universal.dimensions, { project: "alpha", zone: ZONE_A, cert_type: "universal" });
  assert.equal(universal.unit, "days");
  assert.deepEqual(universal.points, [{ from: "2026-11-18", to: "2026-11-18", value: 47, completeness: "complete" }]);
  assert.equal(find(snapshot, "ssl_cert_days_to_expiry", { cert_type: "custom" }).points[0].value, 102);
  assert.equal(find(snapshot, "ssl_cert_days_to_expiry", { cert_type: "advanced" }), undefined);
assert.ok(!JSON.stringify(snapshot.notes).includes("example.test"));
});

test("point in time series are skipped when the range does not include today", async () => {
  const ctx = makeContext(featureRoute({ packs: PACKS }), { zones: ONE_ZONE, accountId: ACCOUNT });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.ok(!snapshot.series.some((item) => ["ssl_cert_days_to_expiry", "cf_plan_price_usd", "cf_account_subscriptions_price_usd"].includes(item.metric)));
  assert.ok(!ctx.calls.some((call) => call.path.endsWith("/certificate_packs") || call.path.endsWith("/subscription")));
});

test("certificate failures and empty answers become an unknown series with a class only note", async () => {
  const denied = makeContext(featureRoute({ packs: () => restFail(403, `no ${TOKEN}`, 10000) }), { zones: ONE_ZONE });
  const failed = await collectSourceSnapshot(denied, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  const series = find(failed, "ssl_cert_days_to_expiry", { cert_type: "unknown" });
  assert.deepEqual(series.points, [{ from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" }]);
  assert.ok(failed.notes.some((note) => /ssl_cert_days_to_expiry unavailable: permission denied \(certificate_packs\)/.test(note)));
  assert.ok(!JSON.stringify(failed).includes(TOKEN));
  const none = await collectSourceSnapshot(makeContext(featureRoute({ packs: {} }), { zones: ONE_ZONE }), { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.equal(find(none, "ssl_cert_days_to_expiry", { cert_type: "unknown" }).points[0].value, null);
  assert.ok(none.notes.some((note) => /no active edge certificate packs/.test(note)));
});

test("zone subscriptions yield the monthly USD price and days to renewal", async () => {
  const subscription = {
    price: 240,
    currency: "usd",
    frequency: "yearly",
    state: "Paid",
    current_period_end: "2026-12-18T12:00:00Z",
    rate_plan: { public_name: "Pro Website" },
  };
  const ctx = makeContext(featureRoute({ subscription }), { zones: ONE_ZONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const price = find(snapshot, "cf_plan_price_usd", { zone: ZONE_A });
  assert.equal(price.unit, "usd");
  assert.equal(price.points[0].value, 20);
  assert.equal(find(snapshot, "cf_subscription_days_to_renewal", { zone: ZONE_A }).points[0].value, 30);
  assert.ok(snapshot.notes.some((note) => /: plan Pro$/.test(note)));
  assert.ok(!snapshot.notes.some((note) => /Pro Website/.test(note)));
});

test("free, foreign currency and unrecognized frequency subscriptions are handled without inventing prices", async () => {
  const run = async (subscription) => {
    const ctx = makeContext(featureRoute({ subscription }), { zones: ONE_ZONE });
    return collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  };
  const free = await run({ price: 0, frequency: "", state: "Paid", rate_plan: { id: "free" } });
  assert.equal(find(free, "cf_plan_price_usd").points[0].value, 0);
  assert.equal(find(free, "cf_subscription_days_to_renewal").points[0].value, null);
  const euro = await run({ price: 20, currency: "EUR", frequency: "monthly" });
  assert.equal(find(euro, "cf_plan_price_usd").points[0].value, null);
  assert.ok(euro.notes.some((note) => /price not in USD/.test(note)));
  const odd = await run({ price: 20, currency: "USD", frequency: "weekly" });
  assert.equal(find(odd, "cf_plan_price_usd").points[0].completeness, "unknown");
  assert.ok(odd.notes.some((note) => /unrecognized billing frequency/.test(note)));
  const none = await run(null);
  assert.equal(find(none, "cf_plan_price_usd").points[0].value, null);
  assert.ok(none.notes.some((note) => /no subscription returned/.test(note)));
  const denied = makeContext(featureRoute({ subscription: () => restFail(403, "Billing", 10000) }), { zones: ONE_ZONE });
  const failed = await collectSourceSnapshot(denied, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.equal(find(failed, "cf_plan_price_usd").points[0].value, null);
  assert.ok(failed.notes.some((note) => /cf_plan_price_usd unavailable: permission denied \(subscription\)/.test(note)));
});

test("account subscriptions sum the active monthly prices and take the soonest renewal", async () => {
  const accountSubscriptions = [
    { price: 20, currency: "USD", frequency: "monthly", state: "Paid", current_period_end: "2026-12-18T12:00:00Z" },
    { price: 120, currency: "USD", frequency: "yearly", state: "Paid", current_period_end: "2027-06-18T12:00:00Z" },
    { price: 0, state: "Paid" },
    { price: 99, currency: "USD", frequency: "monthly", state: "Cancelled" },
  ];
  const ctx = makeContext(featureRoute({ accountSubscriptions }), { zones: ONE_ZONE, accountId: ACCOUNT });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const price = find(snapshot, "cf_account_subscriptions_price_usd");
  assert.deepEqual(price.dimensions, { project: "account" });
  assert.equal(price.points[0].value, 30);
  assert.equal(find(snapshot, "cf_account_subscription_days_to_renewal").points[0].value, 30);
  const mixed = makeContext(featureRoute({ accountSubscriptions: [{ price: 5, currency: "EUR", frequency: "monthly" }] }), { zones: ONE_ZONE, accountId: ACCOUNT });
  const unknown = await collectSourceSnapshot(mixed, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.equal(find(unknown, "cf_account_subscriptions_price_usd").points[0].value, null);
  assert.ok(unknown.notes.some((note) => /account subscriptions: price not in USD/.test(note)));
  const denied = makeContext(featureRoute({ accountSubscriptions: () => restFail(403, "no", 10000) }), { zones: ONE_ZONE, accountId: ACCOUNT });
  const failed = await collectSourceSnapshot(denied, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(failed.notes.some((note) => /account: cf_account_subscriptions_price_usd unavailable: permission denied \(account subscriptions\)/.test(note)));
  assert.deepEqual(find(failed, "cf_account_subscriptions_price_usd").points, [{ from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" }]);
  assert.equal(find(failed, "cf_account_subscription_days_to_renewal").points[0].value, null);
});

function novemberDays(last = 18) {
  return Array.from({ length: last }, (_, index) => `2026-11-${String(index + 1).padStart(2, "0")}T00:00:00Z`);
}

function octoberDays() {
  return Array.from({ length: 31 }, (_, index) => `2026-10-${String(index + 1).padStart(2, "0")}T00:00:00Z`);
}

function r2Data() {
  return {
    r2Storage: [
      ...novemberDays().map((day) => storageRow(day, "media", 20e9, 100)),
      ...novemberDays().map((day) => storageRow(day, "logs", 5e9, 10)),
    ],
    r2Operations: [
      opsRow("2026-11-10T01:00:00Z", "media", "PutObject", 1500000),
      opsRow("2026-11-10T02:00:00Z", "media", "PutObject", 500000),
      opsRow("2026-11-10T03:00:00Z", "media", "GetObject", 12000000),
      opsRow("2026-11-10T03:00:00Z", "media", "DeleteObject", 1000),
      opsRow("2026-11-11T03:00:00Z", "logs", "ListObjects", 500000),
    ],
    r2Bandwidth: [bandwidthRow("2026-11-10T03:00:00Z", "media", 1e9, 2e8)],
  };
}

function r2Context(data = {}, options = {}) {
  return makeContext(featureRoute({ ...r2Data(), ...data }), {
    zones: ONE_ZONE,
    accountId: ACCOUNT,
    r2Buckets: parseR2Buckets("media:alpha"),
    ...options,
  });
}

test("R2 daily usage series carry storage, objects, Class A/B operations and transfer per bucket", async () => {
  const ctx = r2Context();
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-09", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const media = { project: "alpha", bucket: "media" };
  const day = (metric, from, dims = media) => pointsByFrom(find(snapshot, metric, dims)).get(from);
  assert.equal(day("r2_storage_bytes", "2026-11-10").value, 20e9);
  assert.equal(day("r2_objects", "2026-11-10").value, 100);
  assert.equal(day("r2_class_a_ops", "2026-11-10").value, 2000000);
  assert.equal(day("r2_class_b_ops", "2026-11-10").value, 12000000);
  assert.equal(day("r2_class_a_ops", "2026-11-11").value, 0);
  assert.equal(day("r2_class_a_ops", "2026-11-11").completeness, "complete");
  assert.equal(day("r2_bytes_downloaded", "2026-11-10").value, 1e9);
  assert.equal(day("r2_bytes_uploaded", "2026-11-10").value, 2e8);
  assert.equal(day("r2_storage_bytes", "2026-11-18").completeness, "partial");
  assert.equal(day("r2_class_a_ops", "2026-11-11", { project: "unmapped", bucket: "logs" }).value, 500000);
  const query = ctx.calls.find((call) => call.body?.query?.includes("r2StorageAdaptiveGroups"));
  assert.equal(query.body.variables.accountTag, ACCOUNT);
  assert.equal(query.body.variables.from, "2026-11-01T00:00:00Z");
  assert.equal(query.body.variables.to, "2026-11-19T00:00:00Z");
  assert.ok(!ctx.calls.some((call) => /objectName/.test(call.body?.query ?? "")));
});

test("R2 cost estimate applies the account-wide free allowance and splits it pro rata", async () => {
  const snapshot = await collectSourceSnapshot(r2Context(), { from: "2026-11-01", to: "2026-11-18" }, NOW);
  const cost = (bucket) => find(snapshot, "r2_cost_estimate_usd", { bucket }).points[0];
  const gb = (bucket) => find(snapshot, "r2_storage_gb_month", { bucket }).points[0];
  assert.ok(Math.abs(gb("media").value - 12) < 1e-9);
  assert.ok(Math.abs(gb("logs").value - 3) < 1e-9);
  assert.ok(Math.abs(cost("media").value - 6.18) < 1e-9);
  assert.ok(Math.abs(cost("logs").value - 1.365) < 1e-9);
  assert.equal(cost("media").completeness, "partial");
  assert.deepEqual([cost("media").from, cost("media").to], ["2026-11-01", "2026-11-30"]);
  assert.equal(find(snapshot, "r2_cost_estimate_usd", { bucket: "media" }).unit, "usd");
  assert.ok(Math.abs(cost("media").value + cost("logs").value - 7.545) < 1e-9);
  assert.ok(snapshot.notes.some((note) => /r2_cost_estimate_usd is an estimate from https:\/\/developers\.cloudflare\.com\/r2\/pricing\/ \(checked 2026-11-20\)/.test(note)));
});

test("R2 estimate for a closed month inside the free allowance is complete and zero", async () => {
  const data = {
    r2Storage: octoberDays().map((day) => storageRow(day, "media", 1e9)),
    r2Operations: [],
    r2Bandwidth: [],
  };
  const snapshot = await collectSourceSnapshot(r2Context(data), { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assertSnapshotShape(snapshot);
  const cost = find(snapshot, "r2_cost_estimate_usd", { bucket: "media" }).points[0];
  assert.deepEqual(cost, { from: "2026-10-01", to: "2026-10-31", value: 0, completeness: "complete" });
  assert.equal(find(snapshot, "r2_storage_gb_month", { bucket: "media" }).points[0].value, 1);
  const ops = find(snapshot, "r2_class_a_ops", { bucket: "media" }).points[0];
  assert.deepEqual([ops.value, ops.completeness], [0, "complete"]);
  const egress = find(snapshot, "r2_bytes_downloaded", { bucket: "media" }).points[0];
  assert.equal(egress.value, 0);
});

test("a missing storage day makes the estimate unknown instead of zero", async () => {
  const data = r2Data();
  data.r2Storage = data.r2Storage.filter((row) => !(row.dimensions.datetime.startsWith("2026-11-05")));
  const snapshot = await collectSourceSnapshot(r2Context(data), { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const cost = find(snapshot, "r2_cost_estimate_usd", { bucket: "media" }).points[0];
  assert.deepEqual([cost.value, cost.completeness], [null, "unknown"]);
  assert.equal(find(snapshot, "r2_storage_gb_month", { bucket: "media" }).points[0].value, null);
  const missingDay = pointsByFrom(find(snapshot, "r2_storage_bytes", { bucket: "media" })).get("2026-11-05");
  assert.deepEqual([missingDay.value, missingDay.completeness], [null, "unknown"]);
});

test("today without a storage row is left out of the accrued month storage", async () => {
  const data = r2Data();
  data.r2Storage = data.r2Storage.filter((row) => !row.dimensions.datetime.startsWith("2026-11-18"));
  const snapshot = await collectSourceSnapshot(r2Context(data), { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(Math.abs(find(snapshot, "r2_storage_gb_month", { bucket: "media" }).points[0].value - (20 * 17) / 30) < 1e-9);
});

test("R2 operations outside Class A, Class B and the free list make the estimate partial with a note", async () => {
  const data = { r2Operations: [opsRow("2026-11-10T03:00:00Z", "media", "WeirdOp", 5), opsRow("2026-11-10T03:00:00Z", "media", "DeleteObject", 9), opsRow("2026-11-10T03:00:00Z", "media", "Idle", 0)] };
  const snapshot = await collectSourceSnapshot(r2Context(data), { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /1 operation types are not classified as Class A or B/.test(note)));
  assert.equal(pointsByFrom(find(snapshot, "r2_class_a_ops", { bucket: "media" })).get("2026-11-10").completeness, "partial");
  const closed = await collectSourceSnapshot(
    r2Context({ r2Storage: octoberDays().map((day) => storageRow(day, "media", 1e9)), r2Operations: [opsRow("2026-10-10T03:00:00Z", "media", "WeirdOp", 5)] }),
    { from: "2026-10-01", to: "2026-10-31" },
    NOW
  );
  assert.equal(find(closed, "r2_cost_estimate_usd", { bucket: "media" }).points[0].completeness, "partial");
});

test("R2 Infrequent Access storage is detected and flagged as outside the estimate", async () => {
  const detected = await collectSourceSnapshot(
    r2Context({ r2Metrics: { standard: {}, infrequentAccess: { published: { payloadSize: 5 } } } }),
    { from: "2026-10-01", to: "2026-10-31" },
    NOW
  );
  assert.ok(detected.notes.some((note) => /Infrequent Access storage detected/.test(note)));
  const absent = await collectSourceSnapshot(r2Context({ r2Metrics: { infrequentAccess: { published: { payloadSize: 0, objectCount: 0 } } } }), { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(!absent.notes.some((note) => /Infrequent Access storage detected/.test(note)));
  const denied = await collectSourceSnapshot(r2Context({ r2Metrics: () => restFail(403, "no", 10000) }), { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(denied.notes.some((note) => /infrequent access detection unavailable: permission denied \(r2 metrics\)/.test(note)));
  assert.ok(!denied.notes.some((note) => /Infrequent Access storage detected/.test(note)));
});

test("R2 dataset failures are classes only and leave the buckets of the other datasets", async () => {
  const data = { r2Storage: () => restFail(403, `denied ${TOKEN}`, 10000) };
  const ctx = r2Context(data);
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.ok(snapshot.notes.some((note) => /r2: storage 2026-11 unavailable: permission denied \(r2 storage\)/.test(note)));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
  const storage = find(snapshot, "r2_storage_bytes", { bucket: "media" });
  assert.ok(storage.points.every((point) => point.value === null));
  assert.equal(find(snapshot, "r2_class_a_ops", { bucket: "media" }).points[9].value, 2000000);
  assert.equal(find(snapshot, "r2_cost_estimate_usd", { bucket: "media" }).points[0].value, null);
});

test("R2 reports an account not returned, no buckets and future months without inventing data", async () => {
  const missing = r2Context({ r2Storage: () => json({ data: { viewer: { accounts: [] } } }), r2Operations: [], r2Bandwidth: [] });
  const snapshot = await collectSourceSnapshot(missing, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /not found or no access \(r2 storage\)/.test(note)));
  const placeholders = snapshot.series.filter((item) => item.metric.startsWith("r2_"));
  assert.equal(placeholders.length, 8);
  assert.ok(placeholders.every((item) => item.dimensions.bucket === "media" && item.dimensions.project === "alpha"));
  assert.ok(placeholders.every((item) => item.points.every((point) => point.value === null && point.completeness === "unknown")));
  assertSnapshotShape(snapshot);
  const unmappedPlaceholders = await collectSourceSnapshot(
    r2Context({ r2Storage: () => restFail(403, "no", 10000), r2Operations: [], r2Bandwidth: [] }, { r2Buckets: [] }),
    { from: "2026-11-01", to: "2026-11-18" },
    NOW
  );
  assert.ok(unmappedPlaceholders.series.filter((item) => item.metric.startsWith("r2_")).every((item) => item.dimensions.bucket === "unknown" && item.dimensions.project === "unmapped"));
  const empty = await collectSourceSnapshot(r2Context({ r2Storage: [], r2Operations: [], r2Bandwidth: [] }), { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(empty.notes.some((note) => /r2: no bucket data returned/.test(note)));
  assert.ok(!empty.series.some((item) => item.metric.startsWith("r2_")));
  const future = r2Context({ r2Storage: [], r2Operations: [], r2Bandwidth: [] });
  const later = await collectSourceSnapshot(future, { from: "2026-12-01", to: "2026-12-31" }, NOW);
  assert.ok(!later.series.some((item) => item.metric.startsWith("r2_")));
  const calls = future.calls.filter((call) => call.body?.query?.includes("r2"));
  assert.equal(calls.length, 0);
});

test("R2 rows without a day, bucket or numbers are tolerated and never become zero", async () => {
  const data = {
    r2Storage: [
      { dimensions: { bucketName: "media" }, max: { payloadSize: 1 } },
      { dimensions: { datetime: "2026-11-05T00:00:00Z" }, max: {} },
      storageRow("2026-11-06T00:00:00Z", "media", 3e9),
      storageRow("2026-11-06T06:00:00Z", "media", 4e9),
      { dimensions: { datetime: "2026-11-07T00:00:00Z", bucketName: "media" }, max: {} },
    ],
    r2Operations: [
      { dimensions: { bucketName: "media" }, sum: { requests: 1 } },
      { dimensions: { datetime: "2026-11-06T00:00:00Z", bucketName: "media", actionType: "GetObject" }, sum: {} },
    ],
    r2Bandwidth: [{ dimensions: { bucketName: "media" } }, { dimensions: { datetime: "2026-11-06T00:00:00Z", bucketName: "media" }, sum: {} }],
  };
  const snapshot = await collectSourceSnapshot(r2Context(data), { from: "2026-11-05", to: "2026-11-08" }, NOW);
  const media = (metric, from) => pointsByFrom(find(snapshot, metric, { bucket: "media" })).get(from);
  assert.equal(media("r2_storage_bytes", "2026-11-06").value, 4e9);
  assert.equal(media("r2_storage_bytes", "2026-11-07").value, null);
  assert.equal(media("r2_class_b_ops", "2026-11-06").value, null);
  assert.equal(media("r2_bytes_downloaded", "2026-11-06").value, null);
  assert.ok(find(snapshot, "r2_storage_bytes", { bucket: "(invalid bucket)" }));
  assertSnapshotShape(snapshot);
});

test("R2 and account series are off without CLOUDFLARE_ACCOUNT_ID", async () => {
  const ctx = makeContext(featureRoute(r2Data()), { zones: ONE_ZONE });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(!snapshot.series.some((item) => item.metric.startsWith("r2_") || item.metric.startsWith("cf_account")));
  assert.ok(!ctx.calls.some((call) => /r2|accounts/.test(call.path + (call.body?.query ?? ""))));
});

test("the snapshot revision ignores generation time and the snapshot stays read-only", async () => {
  const run = (now) => collectSourceSnapshot(r2Context(), { from: "2026-11-01", to: "2026-11-18" }, now);
  const first = await run(NOW);
  const ctx = r2Context();
  const second = await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, new Date("2026-11-18T12:30:00Z"));
  assert.equal(first.revision, second.revision);
  assert.ok(ctx.calls.every((call) => call.method === "GET" || call.path === "/graphql"));
  assert.ok(ctx.calls.every((call) => !/mutation/i.test(call.body?.query ?? "")));
  assert.equal(accountGql([]).status, 200);
  assert.equal(restOk(null).status, 200);
});

test("host and security queries that return no zone are reported as not found or no access", async () => {
  const none = () => json({ data: { viewer: { zones: [] } } });
  const ctx = hostContext({ hostRows: none, securityRows: none });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-16", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /unavailable: not found or no access \(httpRequestsAdaptiveGroups\)/.test(note)));
  assert.ok(snapshot.notes.some((note) => /security_events unavailable: not found or no access \(firewallEventsAdaptiveGroups\)/.test(note)));
});
