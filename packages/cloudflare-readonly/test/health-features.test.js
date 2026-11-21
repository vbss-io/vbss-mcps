import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHosts } from "../src/config.js";
import { collectSourceHealth } from "../src/source.js";
import {
  ACCOUNT,
  assertHealthShape,
  cacheRow,
  featureRoute,
  hostRow,
  json,
  makeContext as baseMakeContext,
  ALL_FEATURES,
  NOW,
  restFail,
  restOk,
  TOKEN,
  ZONE_A,
} from "./helpers.js";

function makeContext(route, options = {}) {
  return baseMakeContext(route, { ...options, features: { ...ALL_FEATURES, r2: options.accountId !== undefined && options.accountId !== null, ...options.features } });
}

const ONE_ZONE = [{ zoneTag: ZONE_A, project: "alpha" }];
const REST_TOKEN = "cf-rest-token-1234567890abcdef";

test("source_health probes every dataset and reports all series available", async () => {
  const ctx = makeContext(
    featureRoute({
      hostRows: [hostRow("2026-11-17", "app.example.net", 200, 5)],
      cacheRows: [cacheRow("2026-11-17", "app.example.net", "hit", 5)],
      packs: [{ type: "universal", status: "active", certificates: [{ expires_on: "2027-02-01T00:00:00Z" }] }],
    }),
    { zones: ONE_ZONE, accountId: ACCOUNT, hosts: parseHosts("app.example.net:alpha") }
  );
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.equal(health.details["feature.hostTraffic"], "on");
  assert.equal(health.details["feature.r2"], "on");
  assert.equal(health.details["token.split"], false);
  for (const key of [
    `series.hostTraffic.${ZONE_A}`,
    `series.securityEvents.${ZONE_A}`,
    `series.sslCertificates.${ZONE_A}`,
    `series.subscription.${ZONE_A}`,
    "series.r2.storage",
    "series.r2.operations",
    "series.r2.bandwidth",
    "series.accountSubscriptions",
  ]) {
    assert.equal(health.details[key], "available", key);
  }
  assert.equal(health.details["series.unavailable"], "");
  assert.equal(health.details[`ssl.${ZONE_A}.soonestDaysToExpiry`], 74);
  assert.deepEqual(health.problems, []);
  assert.ok(ctx.calls.every((call) => call.method === "GET" || call.path === "/graphql"));
});

test("source_health names each unavailable series with the error class only and keeps ok true", async () => {
  const ctx = makeContext(
    featureRoute({
      hostRows: () => restFail(403, `no ${TOKEN}`, 10000),
      securityRows: () => json({ data: null, errors: [{ message: "unknown field firewallEventsAdaptiveGroups" }] }),
      packs: () => restFail(403, "SSL", 10000),
      subscription: () => restFail(404, "x", 1),
      r2Operations: () => restFail(500, "boom", 1),
      accountSubscriptions: () => restFail(429, "slow", 1),
      r2Storage: () => {
        throw new Error("socket closed");
      },
    }),
    { zones: ONE_ZONE, accountId: ACCOUNT, hosts: parseHosts("app.example.net:alpha") }
  );
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  const { details } = health;
  assert.match(details[`series.hostTraffic.${ZONE_A}`], /^unavailable: permission denied \(hostTraffic\); series: host_requests,/);
  assert.match(details[`series.securityEvents.${ZONE_A}`], /^unavailable: dataset unavailable \(securityEvents\); series: security_events$/);
  assert.match(details[`series.sslCertificates.${ZONE_A}`], /^unavailable: permission denied \(sslCertificates\)/);
  assert.match(details[`series.subscription.${ZONE_A}`], /^unavailable: not found \(subscription\); series: cf_plan_price_usd/);
  assert.match(details["series.r2.operations"], /^unavailable: cloudflare error 500 \(r2\); series: r2_storage_bytes/);
  assert.match(details["series.r2.storage"], /^unavailable: network error \(r2\)/);
  assert.match(details["series.accountSubscriptions"], /^unavailable: rate limited \(accountSubscriptions\)/);
  assert.equal(details["series.r2.bandwidth"], "available");
  assert.deepEqual(details["series.unavailable"].split(","), [
    `hostTraffic.${ZONE_A}`,
    `securityEvents.${ZONE_A}`,
    `sslCertificates.${ZONE_A}`,
    `subscription.${ZONE_A}`,
    "r2.storage",
    "r2.operations",
    "accountSubscriptions",
  ]);
  assert.ok(!JSON.stringify(health).includes(TOKEN));
  assert.ok(!JSON.stringify(details).includes("socket closed"));
});

test("source_health reports an unavailable cache ratio separately from the host status series", async () => {
  const ctx = makeContext(
    featureRoute({
      hostRows: [hostRow("2026-11-17", "app.example.net", 200, 5)],
      cacheRows: () => json({ data: null, errors: [{ message: "unknown field cacheStatus" }] }),
    }),
    { zones: ONE_ZONE, hosts: parseHosts("app.example.net:alpha") }
  );
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.details[`series.hostTraffic.${ZONE_A}`], "available");
  assert.match(health.details[`series.hostCache.${ZONE_A}`], /^unavailable: dataset unavailable \(httpRequestsAdaptiveGroups cacheStatus\); series: host_cache_hit_ratio$/);
});

test("source_health shows the features off when their env is absent and does not probe them", async () => {
  const ctx = makeContext(featureRoute(), { zones: ONE_ZONE });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.details["feature.hostTraffic"], "off: CLOUDFLARE_HOSTS not set");
  assert.equal(health.details["feature.r2"], "off: add r2 to CLOUDFLARE_FEATURES (needs CLOUDFLARE_ACCOUNT_ID)");
  assert.equal(health.details[`series.hostTraffic.${ZONE_A}`], undefined);
  assert.equal(health.details["series.r2.storage"], undefined);
  assert.ok(!ctx.calls.some((call) => /r2|clientRequestHTTPHost/.test(call.path + (call.body?.query ?? ""))));
});

test("source_health flags an edge certificate that expires within 14 days as a problem", async () => {
  const packs = [{ type: "universal", status: "active", certificates: [{ expires_on: "2026-11-25T00:00:00Z" }] }];
  const health = await collectSourceHealth(makeContext(featureRoute({ packs }), { zones: ONE_ZONE }), NOW);
  assert.equal(health.ok, false);
  assert.equal(health.details[`ssl.${ZONE_A}.soonestDaysToExpiry`], 6);
  assert.match(health.problems.join("|"), /edge certificate expires in 6 days/);
  const empty = await collectSourceHealth(makeContext(featureRoute({ packs: [] }), { zones: ONE_ZONE }), NOW);
  assert.equal(empty.ok, true);
  assert.equal(empty.details[`ssl.${ZONE_A}.soonestDaysToExpiry`], null);
});

test("source_health verifies both tokens when a separate REST token is configured", async () => {
  const verify = (call) =>
    call.headers.Authorization.includes("rest-token")
      ? restOk({ status: "active", expires_on: "2026-11-25T00:00:00Z" })
      : restOk({ status: "active", expires_on: "2027-06-01T00:00:00Z" });
  const ctx = makeContext(featureRoute({ verify }), { zones: ONE_ZONE, restToken: REST_TOKEN });
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.details["token.split"], true);
  assert.equal(health.details["restToken.status"], "active");
  assert.deepEqual(health.credential, { state: "expiring", expiresAt: "2026-11-25T00:00:00.000Z" });
  const verifies = ctx.calls.filter((call) => call.path === "/user/tokens/verify");
  assert.deepEqual(verifies.map((call) => call.headers.Authorization), [`Bearer ${TOKEN}`, `Bearer ${REST_TOKEN}`]);
  const zoneCall = ctx.calls.find((call) => call.path === `/zones/${ZONE_A}`);
  assert.equal(zoneCall.headers.Authorization, `Bearer ${REST_TOKEN}`);
  const graphql = ctx.calls.find((call) => call.path === "/graphql");
  assert.equal(graphql.headers.Authorization, `Bearer ${TOKEN}`);
  assert.ok(!JSON.stringify(health).includes(REST_TOKEN));
});

test("source_health fails and skips the zones when the REST token is rejected", async () => {
  const verify = (call) =>
    call.headers.Authorization.includes("rest-token") ? restFail(403, `bad ${REST_TOKEN}`, 10000) : restOk({ status: "active" });
  const ctx = makeContext(featureRoute({ verify }), { zones: ONE_ZONE, restToken: REST_TOKEN });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
  assert.match(health.problems.join("|"), /restToken verification failed: permission denied \(\/user\/tokens\/verify\)/);
  assert.equal(health.details[`zone.${ZONE_A}.reachable`], false);
  assert.ok(!JSON.stringify(health).includes(REST_TOKEN));
  const expired = makeContext(featureRoute({ verify: (call) => (call.headers.Authorization.includes("rest-token") ? restOk({ status: "expired" }) : restOk({ status: "active" })) }), {
    zones: ONE_ZONE,
    restToken: REST_TOKEN,
  });
  assert.equal((await collectSourceHealth(expired, NOW)).credential.state, "expired");
});
