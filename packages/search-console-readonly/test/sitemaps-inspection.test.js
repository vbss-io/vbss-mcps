import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyCoverage, collectInspection, COVERAGE_CLASSES, INSPECT_URL, inspectSite, probeInspection, summarizeInspection } from "../src/inspection.js";
import { collectSitemaps, listSitemaps, MAX_CHILD_SITEMAPS } from "../src/sitemaps.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { createEnv, jsonResponse } from "./helpers.js";

const ACME = { siteUrl: "https://www.acme.test/", project: "acme-site" };
const SITEMAPS_URL = "https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fwww.acme.test%2F/sitemaps";

const INDEX = {
  path: "https://www.acme.test/sitemap.xml",
  lastSubmitted: "2026-11-01T00:00:00Z",
  lastDownloaded: "2026-11-17T12:00:00Z",
  isPending: false,
  isSitemapsIndex: true,
  errors: "0",
  warnings: "2",
  contents: [
    { type: "web", submitted: "120", indexed: "99" },
    { type: "image", submitted: "30" },
  ],
};
const CHILD = {
  path: "https://www.acme.test/sitemap-games.xml?v=3",
  isPending: true,
  isSitemapsIndex: false,
  errors: "1",
  contents: [{ type: "web" }],
};

function sitemapApi(call) {
  if (call.url.includes("sitemapIndex=")) return { sitemap: [CHILD, INDEX] };
  return { sitemap: [INDEX] };
}

function point(snapshot, metric, dimensions) {
  const found = snapshot.series.find(
    (entry) => entry.metric === metric && Object.entries(dimensions).every(([key, value]) => entry.dimensions[key] === value)
  );
  return found?.points[0];
}

test("listSitemaps follows an index to its children once", async () => {
  const env = createEnv({ api: async (call) => sitemapApi(call) });
  const entries = await listSitemaps(env.ctx, ACME);
  assert.deepEqual(entries.map((entry) => entry.path), [INDEX.path, CHILD.path]);
  assert.equal(env.apiCalls.length, 2);
  assert.equal(env.apiCalls[0].url, SITEMAPS_URL);
  assert.equal(env.apiCalls[0].method, "GET");
  assert.equal(env.apiCalls[1].url, `${SITEMAPS_URL}?sitemapIndex=${encodeURIComponent(INDEX.path)}`);
  const empty = createEnv({ api: async () => ({}) });
  assert.deepEqual(await listSitemaps(empty.ctx, ACME), []);
});

test("listSitemaps caps the number of indexes it expands and skips entries without a path", async () => {
  const many = Array.from({ length: MAX_CHILD_SITEMAPS + 5 }, (_, index) => ({ path: `https://www.acme.test/s${index}.xml`, isSitemapsIndex: true }));
  const env = createEnv({ api: async (call) => (call.url.includes("sitemapIndex=") ? { sitemap: [{ isSitemapsIndex: true }, null] } : { sitemap: [...many, {}] }) });
  const entries = await listSitemaps(env.ctx, ACME);
  assert.equal(entries.length, many.length);
  assert.equal(env.apiCalls.length, 1 + MAX_CHILD_SITEMAPS);
});

test("sitemap health series use paths, never full URLs or query strings", async () => {
  const env = createEnv({ api: async (call) => sitemapApi(call) });
  const result = await collectSitemaps(env.ctx, ACME, "2026-11-18");
  const snapshot = { series: result.series };
  assert.deepEqual(point(snapshot, "sitemap_errors", { sitemap: "/sitemap.xml" }), { from: "2026-11-18", to: "2026-11-18", value: 0, completeness: "complete" });
  assert.equal(point(snapshot, "sitemap_warnings", { sitemap: "/sitemap.xml" }).value, 2);
  assert.equal(point(snapshot, "sitemap_age_since_download", { sitemap: "/sitemap.xml" }).value, 24);
  assert.equal(point(snapshot, "sitemap_pending", { sitemap: "/sitemap.xml" }).value, 0);
  assert.equal(point(snapshot, "sitemap_pending", { sitemap: "/sitemap-games.xml" }).value, 1);
  assert.equal(point(snapshot, "sitemap_submitted_urls", { sitemap: "/sitemap.xml", contentType: "web" }).value, 120);
  assert.equal(point(snapshot, "sitemap_submitted_urls", { sitemap: "/sitemap.xml", contentType: "image" }).value, 30);
  const never = point(snapshot, "sitemap_age_since_download", { sitemap: "/sitemap-games.xml" });
  assert.deepEqual(never, { from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" });
  assert.equal(point(snapshot, "sitemap_warnings", { sitemap: "/sitemap-games.xml" }).value, null);
  assert.equal(point(snapshot, "sitemap_submitted_urls", { sitemap: "/sitemap-games.xml", contentType: "web" }).completeness, "unknown");
  const json = JSON.stringify(result);
  assert.ok(!json.includes("https://www.acme.test/sitemap") && !json.includes("v=3"));
  assert.ok(!json.includes("indexed"));
});

test("sitemap age with an unparsable date is unknown and duplicate paths collapse", async () => {
  const env = createEnv({
    api: async () => ({
      sitemap: [
        { path: "https://www.acme.test/a.xml", lastDownloaded: "not a date", isPending: "no", contents: [{}, null] },
        { path: "https://www.acme.test/a.xml?x=1", lastDownloaded: "2026-11-17T12:00:00Z" },
      ],
    }),
  });
  const result = await collectSitemaps(env.ctx, ACME, "2026-11-18");
  assert.equal(result.series.filter((entry) => entry.metric === "sitemap_errors").length, 1);
  assert.equal(result.series.find((entry) => entry.metric === "sitemap_age_since_download").points[0].value, null);
  assert.equal(result.series.find((entry) => entry.metric === "sitemap_pending").points[0].value, null);
  assert.equal(result.series.filter((entry) => entry.metric === "sitemap_submitted_urls").length, 0);
});

test("a sitemap listing failure is a classed note and an empty listing is noted", async () => {
  const denied = createEnv({ api: async () => jsonResponse(403, { error: { message: "User cannot see sitemaps for secret-site" } }) });
  const result = await collectSitemaps(denied.ctx, ACME, "2026-11-18");
  assert.deepEqual(result.series, []);
  assert.deepEqual(result.notes, ["acme-site (https://www.acme.test/): sitemaps list failed, permission denied (sitemaps)"]);
  const empty = await collectSitemaps(createEnv({ api: async () => ({}) }).ctx, ACME, "2026-11-18");
  assert.match(empty.notes[0], /no sitemaps are submitted/);
});

function inspectionBody(status) {
  return { inspectionResult: { indexStatusResult: status } };
}

const URLS = ["https://www.acme.test/a", "https://www.acme.test/b", "https://www.acme.test/c", "https://www.acme.test/d", "https://www.acme.test/e"];

function inspectApi(call) {
  assert.equal(call.method, "POST");
  assert.equal(call.url, INSPECT_URL);
  assert.equal(call.body.siteUrl, "https://www.acme.test/");
  const table = {
    "https://www.acme.test/a": { verdict: "PASS", coverageState: "Submitted and indexed", lastCrawlTime: "2026-11-16T12:00:00Z", googleCanonical: "https://www.acme.test/a", userCanonical: "https://www.acme.test/a" },
    "https://www.acme.test/b": { verdict: "NEUTRAL", coverageState: "Crawled - currently not indexed", lastCrawlTime: "2026-11-08T12:00:00Z", googleCanonical: "https://www.acme.test/x", userCanonical: "https://www.acme.test/b" },
    "https://www.acme.test/c": { verdict: "NEUTRAL", coverageState: "Discovered - currently not indexed" },
    "https://www.acme.test/d": { verdict: "FAIL", coverageState: "Blocked by robots.txt", robotsTxtState: "DISALLOWED", lastCrawlTime: "bad" },
    "https://www.acme.test/e": { verdict: "FAIL", coverageState: "Not found (404)" },
  };
  return inspectionBody(table[call.body.inspectionUrl]);
}

test("classifyCoverage maps free text to a bounded set", () => {
  assert.equal(classifyCoverage({ verdict: "PASS", coverageState: "anything" }), "indexed");
  assert.equal(classifyCoverage({ verdict: "FAIL", indexingState: "BLOCKED_BY_ROBOTS_TXT" }), "blocked");
  assert.equal(classifyCoverage({ verdict: "FAIL", coverageState: "Blocked due to access forbidden (403)" }), "blocked");
  assert.equal(classifyCoverage({ verdict: "NEUTRAL", coverageState: "Crawled - currently not indexed" }), "crawled_not_indexed");
  assert.equal(classifyCoverage({ verdict: "NEUTRAL", coverageState: "Discovered - currently not indexed" }), "discovered_not_indexed");
  assert.equal(classifyCoverage({ verdict: "FAIL", coverageState: "Server error (5xx)" }), "error");
  assert.equal(classifyCoverage({ verdict: "NEUTRAL", coverageState: "Page with redirect" }), "other");
  assert.equal(classifyCoverage({ verdict: "NEUTRAL" }), "other");
  assert.equal(summarizeInspection({}, 0), null);
  assert.equal(summarizeInspection({ inspectionResult: {} }, 0), null);
});

test("URL inspection series count index status without emitting URLs or coverage text", async () => {
  const env = createEnv({ api: async (call) => inspectApi(call) });
  const result = await collectInspection(env.ctx, ACME, URLS, "2026-11-18");
  const snapshot = { series: result.series };
  assert.equal(point(snapshot, "inspected_urls", {}).value, 5);
  assert.equal(point(snapshot, "inspected_urls", {}).completeness, "complete");
  assert.equal(point(snapshot, "indexed_urls", {}).value, 1);
  assert.equal(point(snapshot, "indexed_ratio", {}).value, 0.2);
  assert.equal(point(snapshot, "canonical_mismatch_urls", {}).value, 1);
  assert.equal(point(snapshot, "blocked_robots_urls", {}).value, 1);
  assert.equal(point(snapshot, "days_since_last_crawl_max", {}).value, 10);
  assert.equal(point(snapshot, "days_since_last_crawl_p50", {}).value, 6);
  for (const coverageClass of COVERAGE_CLASSES) {
    assert.equal(point(snapshot, "not_indexed_urls", { coverageClass }).value, coverageClass === "other" ? 0 : 1, coverageClass);
  }
  assert.ok(result.series.every((entry) => entry.dimensions.project === "acme-site"));
  const json = JSON.stringify(result);
  assert.ok(!json.includes("acme.test/") && !json.includes("Crawled") && !json.includes("robots.txt"));
  assert.equal(env.apiCalls.length, 5);
});

test("inspection results are cached per site and day and the daily cap holds", async () => {
  const env = createEnv({ api: async (call) => inspectApi(call) });
  await collectInspection(env.ctx, ACME, URLS, "2026-11-18");
  await collectInspection(env.ctx, ACME, URLS, "2026-11-18");
  assert.equal(env.apiCalls.length, 5);
  await collectInspection(env.ctx, ACME, URLS, "2026-11-19");
  assert.equal(env.apiCalls.length, 10);
  const many = Array.from({ length: 30 }, (_, index) => `https://www.acme.test/m${index}`);
  const capped = createEnv({ api: async () => inspectionBody({ verdict: "PASS" }) });
  const outcome = await inspectSite(capped.ctx, ACME, many, "2026-11-18");
  assert.equal(outcome.results.length, 20);
  assert.equal(capped.apiCalls.length, 20);
  const again = await inspectSite(capped.ctx, ACME, many, "2026-11-18");
  assert.equal(again.results.length, 20);
  assert.equal(capped.apiCalls.length, 20);
});

test("inspection permission errors stop the run and every series is unknown with a classed note", async () => {
  const env = createEnv({ api: async () => jsonResponse(403, { error: { status: "PERMISSION_DENIED", message: "Restricted users cannot inspect" } }) });
  const result = await collectInspection(env.ctx, ACME, URLS, "2026-11-18");
  assert.equal(env.apiCalls.length, 1);
  assert.ok(result.series.every((entry) => entry.points[0].value === null && entry.points[0].completeness === "unknown"));
  assert.deepEqual(result.notes, ["acme-site (https://www.acme.test/): url inspection unavailable, permission denied (urlInspection)"]);
  const rate = createEnv({ api: async () => jsonResponse(429, { error: { message: "quota" } }) });
  const limited = await inspectSite(rate.ctx, ACME, URLS, "2026-11-18");
  assert.equal(limited.unavailable, "rate limited (urlInspection)");
});

test("other inspection failures are counted per URL and mark the series partial", async () => {
  const env = createEnv({
    api: async (call) => {
      if (call.body.inspectionUrl.endsWith("/b")) return jsonResponse(500, { error: { message: "boom" } });
      if (call.body.inspectionUrl.endsWith("/c")) return {};
      return inspectionBody({ verdict: "PASS", lastCrawlTime: "2026-11-17T12:00:00Z" });
    },
  });
  const result = await collectInspection(env.ctx, ACME, URLS.slice(0, 4), "2026-11-18");
  assert.equal(result.series.find((entry) => entry.metric === "inspected_urls").points[0].value, 2);
  assert.equal(result.series.find((entry) => entry.metric === "inspected_urls").points[0].completeness, "partial");
  assert.match(result.notes[0], /2 URLs returned no index status today/);
  assert.equal(result.series.find((entry) => entry.metric === "days_since_last_crawl_max").points[0].value, 1);
});

test("with no crawl times the crawl age series are unknown", async () => {
  const env = createEnv({ api: async () => inspectionBody({ verdict: "NEUTRAL", coverageState: "Discovered" }) });
  const result = await collectInspection(env.ctx, ACME, URLS.slice(0, 1), "2026-11-18");
  assert.equal(result.series.find((entry) => entry.metric === "days_since_last_crawl_max").points[0].value, null);
  assert.equal(result.series.find((entry) => entry.metric === "days_since_last_crawl_p50").points[0].value, null);
});

test("probeInspection reports availability and its reason", async () => {
  const ok = createEnv({ api: async () => inspectionBody({ verdict: "PASS" }) });
  assert.deepEqual(await probeInspection(ok.ctx, ACME, URLS, "2026-11-18"), { available: true, reason: null });
  assert.equal(ok.apiCalls.length, 1);
  const denied = createEnv({ api: async () => jsonResponse(403, { error: { message: "no" } }) });
  assert.deepEqual(await probeInspection(denied.ctx, ACME, URLS, "2026-11-18"), { available: false, reason: "permission denied (urlInspection)" });
  const empty = createEnv({ api: async () => ({}) });
  assert.deepEqual(await probeInspection(empty.ctx, ACME, URLS, "2026-11-18"), { available: false, reason: "search console error (urlInspection)" });
});

test("the snapshot adds sitemap and inspection series next to the base series", async () => {
  const env = createEnv({
    sites: [ACME],
    extraConfig: { features: new Set(["sitemaps"]), inspectUrls: new Map([[ACME.siteUrl, URLS]]) },
    api: async (call) => {
      if (call.method === "GET") return sitemapApi(call);
      if (call.url === INSPECT_URL) return inspectApi(call);
      return { rows: [{ keys: [], clicks: 1, impressions: 2, ctr: 0.5, position: 3 }] };
    },
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-11-01", to: "2026-11-18" });
  assert.ok(snapshot.series.some((entry) => entry.metric === "sitemap_errors"));
  assert.equal(point(snapshot, "inspected_urls", { project: "acme-site" }).value, 5);
  assert.equal(point(snapshot, "sitemap_pending", { sitemap: "/sitemap-games.xml" }).from, "2026-11-18");
  assert.ok(!JSON.stringify(snapshot).includes("acme.test/a"));
});

test("source_health reports the feature set and feature-detects sitemaps and URL inspection", async () => {
  const env = createEnv({
    sites: [ACME],
    extraConfig: {
      features: new Set(["sitemaps", "devices"]),
      types: ["image"],
      pageGroups: new Map([["acme-site", [{ name: "g", matches: () => false }]]]),
      brandRegexes: new Map([["acme-site", "acme"]]),
      inspectUrls: new Map([[ACME.siteUrl, URLS]]),
      allowRawQueries: true,
      minImpressions: 70,
    },
    api: async (call) => {
      if (call.url === INSPECT_URL) return inspectApi(call);
      if (call.method === "GET" && call.url.endsWith("/sitemaps")) return { sitemap: [INDEX] };
      if (call.method === "GET") return { permissionLevel: "siteRestrictedUser" };
      return { rows: [{ keys: ["2026-11-14"], impressions: 4 }] };
    },
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, true);
  assert.equal(health.details.features, "devices,sitemaps");
  assert.equal(health.details.types, "image");
  assert.equal(health.details.minImpressions, 70);
  assert.equal(health.details.rawQueriesAllowed, true);
  assert.equal(health.details["acme-site.pageGroups"], 1);
  assert.equal(health.details["acme-site.brandRegex"], true);
  assert.equal(health.details["acme-site.inspectUrls"], 5);
  assert.equal(health.details["acme-site.sitemaps"], "available");
  assert.equal(health.details["acme-site.sitemapCount"], 1);
  assert.equal(health.details["acme-site.urlInspection"], "available");
  assert.equal(env.apiCalls.filter((call) => call.url === INSPECT_URL).length, 1);
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-11-01", to: "2026-11-18" });
  assert.equal(point(snapshot, "inspected_urls", { project: "acme-site" }).value, 5);
  assert.equal(env.apiCalls.filter((call) => call.url === INSPECT_URL).length, 5);
});

test("source_health marks sitemaps and inspection unavailable with a class and stays ok", async () => {
  const env = createEnv({
    sites: [ACME],
    extraConfig: { features: new Set(["sitemaps"]), inspectUrls: new Map([[ACME.siteUrl, URLS]]) },
    api: async (call) => {
      if (call.url === INSPECT_URL) return jsonResponse(403, { error: { message: "Restricted" } });
      if (call.method === "GET" && call.url.endsWith("/sitemaps")) return jsonResponse(404, { error: { message: "none" } });
      if (call.method === "GET") return { permissionLevel: "siteRestrictedUser" };
      return { rows: [] };
    },
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, true);
  assert.equal(health.details["acme-site.sitemaps"], "unavailable: not found (sitemaps)");
  assert.equal(health.details["acme-site.urlInspection"], "unavailable: permission denied (urlInspection)");
  assert.ok(!JSON.stringify(health).includes("Restricted users"));
});

test("source_health without optional features keeps the old probes only", async () => {
  const env = createEnv({ sites: [ACME], api: async (call) => (call.method === "GET" ? { permissionLevel: "siteOwner" } : { rows: [] }) });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.details.features, "none");
  assert.equal(health.details.types, "none");
  assert.equal(health.details["acme-site.sitemaps"], undefined);
  assert.equal(health.details["acme-site.urlInspection"], undefined);
  assert.equal(env.apiCalls.length, 2);
});
