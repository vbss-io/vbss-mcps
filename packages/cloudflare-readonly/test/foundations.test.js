import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../src/client.js";
import { sumDays } from "../src/cloudflare.js";
import { loadConfig, parseHosts, parseR2Buckets, projectForBucket, projectForHost } from "../src/config.js";
import {
  adaptiveWindow,
  classifyError,
  dailyPoints,
  eachDay,
  floorDays,
  ratioOf,
  safeDimension,
  sumNullable,
} from "../src/util.js";
import { json, makeFetch, restOk, TOKEN } from "./helpers.js";

test("sumNullable and ratioOf return null instead of treating missing values as zero", () => {
  assert.equal(sumNullable([1, 2, 3]), 6);
  assert.equal(sumNullable([]), 0);
  assert.equal(sumNullable([1, null, 3]), null);
  assert.equal(sumNullable([1, undefined]), null);
  assert.equal(ratioOf(1, 4), 0.25);
  assert.equal(ratioOf(0, 4), 0);
  assert.equal(ratioOf(null, 4), null);
  assert.equal(ratioOf(1, null), null);
  assert.equal(ratioOf(1, 0), null);
});

test("sumDays propagates an unknown field instead of summing it as zero", () => {
  const totals = sumDays([
    { requests: 1, cachedRequests: 2, pageViews: null, uniques: 4, threats: 5, bytes: 6 },
    { requests: 10, cachedRequests: 20, pageViews: 30, uniques: 40, threats: 50, bytes: 60 },
  ]);
  assert.equal(totals.pageViews, null);
  assert.equal(totals.requests, 11);
});

test("eachDay lists inclusive days and floorDays truncates", () => {
  assert.deepEqual(eachDay("2026-02-27", "2026-03-01"), ["2026-02-27", "2026-02-28", "2026-03-01"]);
  assert.deepEqual(eachDay("2026-03-02", "2026-03-01"), []);
  assert.equal(floorDays(0, 86400000 * 2.9), 2);
  assert.equal(floorDays(86400000, 0), -1);
});

test("classifyError returns only classes and the resource, never the message", () => {
  const secret = "free text with 10.0.0.1";
  const cases = [
    [{ status: 400, message: secret }, "bad request (r)"],
    [{ status: 401, message: secret }, "unauthorized (r)"],
    [{ status: 403, message: secret }, "permission denied (r)"],
    [{ status: 404, message: secret }, "not found (r)"],
    [{ status: 429, message: secret }, "rate limited (r)"],
    [{ status: 502, message: secret }, "cloudflare error 502 (r)"],
    [{ status: null, message: secret }, "network error (r)"],
    [{ status: 418, message: secret }, "cloudflare error 418 (r)"],
    [{ status: 200, detail: "does not have access to the path", message: secret }, "permission denied (r)"],
    [{ status: 200, detail: "unknown field firewallEventsAdaptiveGroups", message: secret }, "dataset unavailable (r)"],
    [{ status: 200, errorCount: 3, detail: secret, message: secret }, "graphql error (3)"],
    [{ status: 200, code: "network", message: secret }, "network error (r)"],
    [{ status: 200, message: secret }, "cloudflare error (r)"],
    [{ status: 200, code: "not_returned", message: secret }, "not found or no access (r)"],
    [undefined, "network error (r)"],
  ];
  for (const [error, expected] of cases) {
    assert.equal(classifyError(error, "r"), expected);
    assert.ok(!classifyError(error, "r").includes("10.0.0.1"));
  }
  assert.equal(classifyError({ status: 200 }, "r"), "cloudflare error (r)");
});

test("safeDimension keeps dimension values inside the safe alphabet", () => {
  assert.equal(safeDimension("app.example.net"), "app.example.net");
  assert.equal(safeDimension("a b/c?x=1"), "a_b_c_x_1");
  assert.equal(safeDimension(""), "unknown");
  assert.equal(safeDimension(null), "unknown");
  assert.equal(safeDimension(5, "x"), "x");
  assert.equal(safeDimension("a".repeat(300)).length, 253);
});

test("adaptiveWindow clamps the query to the 30 day retention and today", () => {
  assert.deepEqual(adaptiveWindow({ from: "2026-09-01", to: "2026-11-30" }, "2026-11-18"), {
    earliest: "2026-10-20",
    query: { from: "2026-10-20", to: "2026-11-18" },
  });
  assert.deepEqual(adaptiveWindow({ from: "2026-11-10", to: "2026-11-12" }, "2026-11-18").query, {
    from: "2026-11-10",
    to: "2026-11-12",
  });
  assert.equal(adaptiveWindow({ from: "2026-08-01", to: "2026-09-30" }, "2026-11-18").query, null);
  assert.equal(adaptiveWindow({ from: "2026-11-25", to: "2026-11-30" }, "2026-11-18").query, null);
});

test("dailyPoints coalesces the retention gap and the future, and marks today partial", () => {
  const points = dailyPoints({ from: "2026-10-15", to: "2026-11-20" }, { earliest: "2026-10-20", today: "2026-11-18" }, (day) =>
    day === "2026-11-01" ? null : day === "2026-11-02" ? { value: null } : { value: 1, partial: day === "2026-11-03" }
  );
  assert.deepEqual(points[0], { from: "2026-10-15", to: "2026-10-19", value: null, completeness: "unknown" });
  assert.equal(points[1].from, "2026-10-20");
  const byDay = new Map(points.map((point) => [point.from, point]));
  assert.equal(byDay.get("2026-11-01").completeness, "unknown");
  assert.equal(byDay.get("2026-11-02").completeness, "unknown");
  assert.equal(byDay.get("2026-11-03").completeness, "partial");
  assert.equal(byDay.get("2026-11-04").completeness, "complete");
  assert.equal(byDay.get("2026-11-18").completeness, "partial");
  assert.deepEqual(points[points.length - 1], { from: "2026-11-19", to: "2026-11-20", value: null, completeness: "unknown" });
});

test("dailyPoints handles ranges fully in the past gap or fully in the future", () => {
  const old = dailyPoints({ from: "2026-08-01", to: "2026-08-03" }, { earliest: "2026-10-20", today: "2026-11-18" }, () => ({ value: 1 }));
  assert.deepEqual(old, [{ from: "2026-08-01", to: "2026-08-03", value: null, completeness: "unknown" }]);
  const future = dailyPoints({ from: "2026-12-01", to: "2026-12-03" }, { today: "2026-11-18" }, () => ({ value: 1 }));
  assert.deepEqual(future, [{ from: "2026-12-01", to: "2026-12-03", value: null, completeness: "unknown" }]);
});

test("parseHosts reads exact and wildcard hosts and rejects bad entries", () => {
  assert.deepEqual(parseHosts(" App.EXAMPLE.net:alpha , *.ridgeline.example.org:retro "), [
    { host: "app.example.net", project: "alpha", wildcard: false },
    { host: "*.ridgeline.example.org", project: "retro", wildcard: true },
  ]);
  assert.deepEqual(parseHosts(undefined), []);
  assert.throws(() => parseHosts("app.example.net"), /expected host:project/);
  assert.throws(() => parseHosts("localhost:alpha"), /expected host:project/);
  assert.throws(() => parseHosts("a.b.io:al pha"), /expected host:project/);
  assert.throws(() => parseHosts("a.b.io:alpha,A.b.io:beta"), /Duplicate host/);
});

test("projectForHost prefers exact then the longest wildcard and falls back to unmapped", () => {
  const hosts = parseHosts("app.example.net:exact,*.example.net:wild,*.api.example.net:deep");
  assert.equal(projectForHost(hosts, "app.example.net"), "exact");
  assert.equal(projectForHost(hosts, "x.example.net"), "wild");
  assert.equal(projectForHost(hosts, "x.api.example.net"), "deep");
  assert.equal(projectForHost(hosts, "example.net"), "unmapped");
  assert.equal(projectForHost(hosts, "other.com"), "unmapped");
  assert.equal(projectForHost(hosts, undefined), "unmapped");
  assert.equal(projectForHost([], "a.b.io"), "unmapped");
});

test("parseR2Buckets and projectForBucket map buckets and fall back to unmapped", () => {
  const buckets = parseR2Buckets("media:alpha, logs-1:beta");
  assert.deepEqual(buckets, [
    { bucket: "media", project: "alpha" },
    { bucket: "logs-1", project: "beta" },
  ]);
  assert.equal(projectForBucket(buckets, "media"), "alpha");
  assert.equal(projectForBucket(buckets, "x"), "unmapped");
  assert.deepEqual(parseR2Buckets(""), []);
  assert.throws(() => parseR2Buckets("media"), /expected bucket:project/);
  assert.throws(() => parseR2Buckets("Bad Name:alpha"), /expected bucket:project/);
  assert.throws(() => parseR2Buckets("media:a,media:b"), /Duplicate bucket/);
});

test("loadConfig reads the optional hosts, buckets and REST token with fallback", () => {
  const base = { CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_ZONES: "aaa:alpha" };
  const config = loadConfig({
    ...base,
    CLOUDFLARE_REST_API_TOKEN: " rest ",
    CLOUDFLARE_HOSTS: "a.example.net:alpha",
    CLOUDFLARE_R2_BUCKETS: "media:alpha",
  });
  assert.equal(config.restToken, "rest");
  assert.equal(config.hosts.length, 1);
  assert.equal(config.r2Buckets.length, 1);
  assert.equal(loadConfig(base).restToken, "tok");
  assert.throws(() => loadConfig({ ...base, CLOUDFLARE_HOSTS: "bad" }), /CLOUDFLARE_HOSTS/);
});

test("the client sends GET with the REST token and POST graphql with the primary token", async () => {
  const { fetchImpl, calls } = makeFetch((call) => (call.method === "POST" ? json({ data: { ok: 1 } }) : restOk({ ok: 1 })));
  const client = createClient({ token: TOKEN, restToken: "rest-token-abcdef123456", fetchImpl, sleep: async () => {} });
  await client.get("/zones/x");
  await client.get("/user/tokens/verify", undefined, { primary: true });
  await client.graphql("query { viewer { zones { zoneTag } } }");
  assert.deepEqual(
    calls.map((call) => call.headers.Authorization),
    ["Bearer rest-token-abcdef123456", `Bearer ${TOKEN}`, `Bearer ${TOKEN}`]
  );
  assert.deepEqual(client.secrets, [TOKEN, "rest-token-abcdef123456"]);
});

test("the client redacts the REST token from errors and keeps one secret when tokens match", async () => {
  const { fetchImpl } = makeFetch(() => {
    throw new Error("boom rest-token-abcdef123456");
  });
  const client = createClient({ token: TOKEN, restToken: "rest-token-abcdef123456", fetchImpl, sleep: async () => {} });
  await assert.rejects(client.get("/zones/x"), (error) => !error.message.includes("rest-token-abcdef123456"));
  assert.deepEqual(createClient({ token: TOKEN, fetchImpl }).secrets, [TOKEN]);
});

test("the read-only guard still refuses any other POST path", async () => {
  const { fetchImpl, calls } = makeFetch(() => restOk({}));
  const client = createClient({ token: TOKEN, fetchImpl });
  await assert.rejects(client.request("POST", "/accounts/acc1/subscriptions", { body: { query: "query {}" } }), /read-only/);
  await assert.rejects(client.request("POST", "/zones/x/ssl/certificate_packs"), /read-only/);
  assert.equal(calls.length, 0);
});
