import assert from "node:assert/strict";
import { createClient } from "../src/client.js";

export const TOKEN = "cf-test-token-1234567890abcdef";
export const ZONE_A = "aaaa1111aaaa1111aaaa1111aaaa1111";
export const ZONE_B = "bbbb2222bbbb2222bbbb2222bbbb2222";
export const NOW = new Date("2026-11-18T12:00:00Z");

export function json(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

export function restOk(result) {
  return json({ success: true, errors: [], messages: [], result });
}

export function restFail(status, message, code = 1000, headers = {}) {
  return json({ success: false, errors: [{ code, message }], result: null }, { status, headers });
}

export function dayRow(date, base = 1) {
  return {
    dimensions: { date },
    sum: { requests: 100 * base, cachedRequests: 60 * base, pageViews: 10 * base, bytes: 1000 * base, threats: base },
    uniq: { uniques: 5 * base },
  };
}

export function gqlRows(rows) {
  return json({ data: { viewer: { zones: [{ httpRequests1dGroups: rows }] } }, errors: null });
}

export function makeFetch(route) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const call = {
      url: parsed,
      path: parsed.pathname.replace("/client/v4", ""),
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : null,
    };
    calls.push(call);
    return route(call, calls.length);
  };
  return { fetchImpl, calls };
}

export const ALL_FEATURES = { security: true, certificates: true, subscriptions: true };

export function makeContext(route, { zones, accountId = null, hosts = [], r2Buckets = [], restToken, features = {} } = {}) {
  const { fetchImpl, calls } = makeFetch(route);
  const delays = [];
  const sleep = async (ms) => {
    delays.push(ms);
  };
  const config = {
    token: TOKEN,
    restToken: restToken ?? TOKEN,
    accountId,
    hosts,
    r2Buckets,
    features: {
      hosts: hosts.length > 0,
      r2: accountId !== null,
      security: false,
      certificates: false,
      subscriptions: false,
      ...features,
    },
    zones: zones ?? [
      { zoneTag: ZONE_A, project: "alpha" },
      { zoneTag: ZONE_B, project: "beta" },
    ],
  };
  const client = createClient({ token: TOKEN, restToken: restToken ?? TOKEN, fetchImpl, sleep });
  return { client, config, calls, delays };
}

export function healthyRoute(call) {
  if (call.path === "/user/tokens/verify") return restOk({ id: "tok1", status: "active" });
  if (call.path.startsWith("/zones/")) {
    return restOk({ id: call.path.split("/")[2], name: "example.test", status: "active", plan: { name: "Free" } });
  }
  if (call.path === "/graphql") {
    return gqlRows([dayRow("2026-11-16"), dayRow("2026-11-17", 2)]);
  }
  throw new Error(`unexpected ${call.method} ${call.path}`);
}

export function makeFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, schema, handler) {
      tools.set(name, { description, schema, handler });
    },
    async call(name, args = {}) {
      return tools.get(name).handler(args);
    },
  };
}

export function parseText(result) {
  return JSON.parse(result.content[0].text);
}

function assertIso(value) {
  assert.equal(typeof value, "string");
  assert.ok(!Number.isNaN(Date.parse(value)), `not an ISO date: ${value}`);
}

export function assertHealthShape(health) {
  assert.equal(health.contractVersion, 1);
  assert.equal(typeof health.ok, "boolean");
  assertIso(health.checkedAt);
  assert.ok(["valid", "expiring", "expired", "unknown"].includes(health.credential.state));
  assert.ok(health.credential.expiresAt === null || typeof health.credential.expiresAt === "string");
  assert.ok(health.coverage.from === null || typeof health.coverage.from === "string");
  assert.ok(health.coverage.to === null || typeof health.coverage.to === "string");
  assert.ok(health.latestDataAt === null || typeof health.latestDataAt === "string");
  for (const value of Object.values(health.details)) {
    assert.ok(["string", "number", "boolean"].includes(typeof value) || value === null);
  }
  assert.ok(Array.isArray(health.problems));
  for (const problem of health.problems) assert.equal(typeof problem, "string");
}

export function assertSnapshotShape(snapshot) {
  assert.equal(snapshot.contractVersion, 1);
  assert.match(snapshot.revision, /^[0-9a-f]{64}$/);
  assertIso(snapshot.period.from);
  assertIso(snapshot.period.to);
  assertIso(snapshot.generatedAt);
  assert.ok(snapshot.rawRef === null || typeof snapshot.rawRef === "string");
  assert.ok(Array.isArray(snapshot.notes));
  for (const series of snapshot.series) {
    assert.equal(typeof series.metric, "string");
    assert.equal(typeof series.unit, "string");
    for (const value of Object.values(series.dimensions)) assert.equal(typeof value, "string");
    assert.ok(series.points.length > 0);
    for (const point of series.points) {
      assert.match(point.from, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(point.to, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(point.value === null || typeof point.value === "number");
      assert.ok(["complete", "partial", "unknown"].includes(point.completeness));
      if (point.value === null) assert.equal(point.completeness, "unknown");
    }
  }
}

export const ACCOUNT = "acc1";

export function zoneGql(field, rows) {
  return json({ data: { viewer: { zones: [{ [field]: rows }] } }, errors: null });
}

export function accountGql(rows) {
  return json({ data: { viewer: { accounts: [{ rows }] } }, errors: null });
}

export function hostRow(date, host, status, count, extra = {}) {
  return {
    count,
    dimensions: { date, clientRequestHTTPHost: host, edgeResponseStatus: status },
    sum: { edgeResponseBytes: count * 10, visits: Math.floor(count / 2) },
    ...extra,
  };
}

export function cacheRow(date, host, cacheStatus, count) {
  return { count, dimensions: { date, clientRequestHTTPHost: host, cacheStatus } };
}

export function securityRow(date, action, source, count) {
  return { count, dimensions: { date, action, source } };
}

export function storageRow(datetime, bucketName, payloadSize, objectCount = 1) {
  return { dimensions: { datetime, bucketName }, max: { payloadSize, metadataSize: 0, objectCount } };
}

export function opsRow(datetime, bucketName, actionType, requests) {
  return { dimensions: { datetime, bucketName, actionType }, sum: { requests } };
}

export function bandwidthRow(datetime, bucketName, bytesDownload, bytesUpload = 0) {
  return { dimensions: { datetime, bucketName }, sum: { bytesDownload, bytesUpload } };
}

export function featureRoute(data = {}) {
  const resolve = (call, name, fallback, wrap) => {
    const value = name in data ? data[name] : fallback;
    return typeof value === "function" ? value(call) : wrap(value);
  };
  return (call) => {
    if (call.path === "/graphql") {
      const query = call.body.query;
      if (query.includes("httpRequests1dGroups")) return resolve(call, "traffic", [dayRow("2026-11-16"), dayRow("2026-11-17", 2)], gqlRows);
      if (query.includes("cacheStatus")) return resolve(call, "cacheRows", [], (rows) => zoneGql("httpRequestsAdaptiveGroups", rows));
      if (query.includes("httpRequestsAdaptiveGroups")) return resolve(call, "hostRows", [], (rows) => zoneGql("httpRequestsAdaptiveGroups", rows));
      if (query.includes("firewallEventsAdaptiveGroups")) return resolve(call, "securityRows", [], (rows) => zoneGql("firewallEventsAdaptiveGroups", rows));
      if (query.includes("r2StorageAdaptiveGroups")) return resolve(call, "r2Storage", [], accountGql);
      if (query.includes("r2OperationsAdaptiveGroups")) return resolve(call, "r2Operations", [], accountGql);
      if (query.includes("r2BandwidthUsageAdaptiveGroups")) return resolve(call, "r2Bandwidth", [], accountGql);
    }
    if (call.path.endsWith("/tokens/verify")) return resolve(call, "verify", { id: "t", status: "active" }, restOk);
    if (call.path.endsWith("/ssl/certificate_packs")) return resolve(call, "packs", [], restOk);
    if (call.path.endsWith("/subscription")) return resolve(call, "subscription", null, restOk);
    if (call.path.endsWith("/subscriptions")) return resolve(call, "accountSubscriptions", [], restOk);
    if (call.path.endsWith("/r2/metrics")) return resolve(call, "r2Metrics", { standard: {} }, restOk);
    if (call.path.startsWith("/zones/")) {
      return resolve(call, "zone", { id: call.path.split("/")[2], name: "example.net", status: "active", plan: { name: "Free" } }, restOk);
    }
    throw new Error(`unexpected ${call.method} ${call.path}`);
  };
}

const HUB_ISO = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function hubIso(value, path) {
  assert.ok(typeof value === "string" && HUB_ISO.test(value) && !Number.isNaN(Date.parse(value)), `${path} must be an ISO date`);
}

export function hubParseHealth(value) {
  assert.equal(value.contractVersion, 1);
  assert.equal(typeof value.ok, "boolean");
  hubIso(value.checkedAt, "checkedAt");
  assert.ok(["valid", "expiring", "expired", "unknown"].includes(value.credential.state));
  if (value.credential.expiresAt !== null) hubIso(value.credential.expiresAt, "credential.expiresAt");
  for (const key of ["from", "to"]) if (value.coverage[key] !== null) hubIso(value.coverage[key], `coverage.${key}`);
  if (value.latestDataAt !== null) hubIso(value.latestDataAt, "latestDataAt");
  for (const [key, entry] of Object.entries(value.details)) {
    assert.ok(entry === null || ["string", "boolean"].includes(typeof entry) || (typeof entry === "number" && Number.isFinite(entry)), `details.${key}`);
  }
  assert.ok(Array.isArray(value.problems) && value.problems.every((item) => typeof item === "string"));
  return value;
}

export function hubParseSnapshot(value) {
  assert.equal(value.contractVersion, 1);
  hubIso(value.period.from, "period.from");
  hubIso(value.period.to, "period.to");
  hubIso(value.generatedAt, "generatedAt");
  for (const item of value.series) {
    assert.ok(item.metric.length > 0 && item.unit.length > 0);
    for (const entry of Object.values(item.dimensions)) assert.equal(typeof entry, "string");
    for (const point of item.points) {
      hubIso(point.from, "point.from");
      hubIso(point.to, "point.to");
      assert.ok(point.value === null || Number.isFinite(point.value));
      assert.ok(["complete", "partial", "unknown"].includes(point.completeness));
    }
  }
  assert.ok(value.notes.every((note) => typeof note === "string"));
  return value;
}
