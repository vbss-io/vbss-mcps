import { MAX_INSPECT_PER_SITE } from "./config.js";
import { errorClass, median } from "./util.js";

export const INSPECT_URL = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";
export const COVERAGE_CLASSES = ["crawled_not_indexed", "discovered_not_indexed", "blocked", "error", "other"];

const DAY_MS = 86400000;
const caches = new WeakMap();

function cacheFor(ctx, siteUrl, day) {
  let all = caches.get(ctx);
  if (!all) {
    all = new Map();
    caches.set(ctx, all);
  }
  const key = `${siteUrl}|${day}`;
  let entry = all.get(key);
  if (!entry) {
    entry = { results: new Map(), unavailable: null, failed: 0 };
    all.set(key, entry);
  }
  return entry;
}

export function classifyCoverage(status) {
  if (status.verdict === "PASS") return "indexed";
  const state = String(status.coverageState ?? "").toLowerCase();
  const blocked = status.robotsTxtState === "DISALLOWED" || status.indexingState === "BLOCKED_BY_ROBOTS_TXT";
  if (blocked || state.includes("robots") || state.includes("blocked")) return "blocked";
  if (state.includes("crawled")) return "crawled_not_indexed";
  if (state.includes("discovered")) return "discovered_not_indexed";
  if (state.includes("error") || state.includes("404") || state.includes("5xx") || state.includes("not found")) return "error";
  return "other";
}

export function summarizeInspection(data, nowMs) {
  const status = data?.inspectionResult?.indexStatusResult;
  if (!status) return null;
  const crawled = status.lastCrawlTime ? Date.parse(status.lastCrawlTime) : Number.NaN;
  return {
    coverageClass: classifyCoverage(status),
    indexed: status.verdict === "PASS",
    canonicalMismatch: Boolean(status.googleCanonical && status.userCanonical && status.googleCanonical !== status.userCanonical),
    robotsBlocked: status.robotsTxtState === "DISALLOWED" || status.indexingState === "BLOCKED_BY_ROBOTS_TXT",
    daysSinceCrawl: Number.isNaN(crawled) ? null : Math.max(0, Math.floor((nowMs - crawled) / DAY_MS)),
  };
}

export async function inspectSite(ctx, site, urls, day) {
  const cache = cacheFor(ctx, site.siteUrl, day);
  for (const url of urls.slice(0, MAX_INSPECT_PER_SITE)) {
    if (cache.results.size >= MAX_INSPECT_PER_SITE || cache.unavailable) break;
    if (cache.results.has(url)) continue;
    try {
      const data = await ctx.client.request("POST", INSPECT_URL, { inspectionUrl: url, siteUrl: site.siteUrl });
      const summary = summarizeInspection(data, ctx.now().getTime());
      if (summary) cache.results.set(url, summary);
      else cache.failed += 1;
    } catch (error) {
      if (error?.status === 401 || error?.status === 403 || error?.status === 429) {
        cache.unavailable = errorClass(error, "urlInspection");
      } else {
        cache.failed += 1;
      }
    }
  }
  return { results: [...cache.results.values()], unavailable: cache.unavailable, failed: cache.failed };
}

function point(day, value, completeness) {
  if (value === null) return { from: day, to: day, value: null, completeness: "unknown" };
  return { from: day, to: day, value, completeness };
}

export async function collectInspection(ctx, site, urls, day) {
  const label = `${site.project} (${site.siteUrl})`;
  const outcome = await inspectSite(ctx, site, urls, day);
  const dims = { project: site.project };
  const notes = [];
  if (outcome.unavailable) notes.push(`${label}: url inspection unavailable, ${outcome.unavailable}`);
  if (outcome.failed > 0) notes.push(`${label}: ${outcome.failed} inspected URLs returned no index status`);
  const results = outcome.results;
  const known = !outcome.unavailable && results.length > 0;
  const completeness = results.length === Math.min(urls.length, MAX_INSPECT_PER_SITE) && outcome.failed === 0 ? "complete" : "partial";
  const count = (predicate) => (known ? results.filter(predicate).length : null);
  const crawl = results.map((entry) => entry.daysSinceCrawl).filter((value) => value !== null);
  const single = (metric, unit, value) => ({ metric, unit, dimensions: dims, points: [point(day, value, completeness)] });
  const series = [
    single("inspected_urls", "urls", known ? results.length : null),
    single("indexed_urls", "urls", count((entry) => entry.indexed)),
    single("indexed_ratio", "ratio", known ? results.filter((entry) => entry.indexed).length / results.length : null),
    single("canonical_mismatch_urls", "urls", count((entry) => entry.canonicalMismatch)),
    single("blocked_robots_urls", "urls", count((entry) => entry.robotsBlocked)),
    single("days_since_last_crawl_max", "days", known && crawl.length > 0 ? Math.max(...crawl) : null),
    single("days_since_last_crawl_p50", "days", known ? median(crawl) : null),
  ];
  for (const coverageClass of COVERAGE_CLASSES) {
    series.push({
      metric: "not_indexed_urls",
      unit: "urls",
      dimensions: { ...dims, coverageClass },
      points: [point(day, count((entry) => entry.coverageClass === coverageClass), completeness)],
    });
  }
  return { series, notes };
}

export async function probeInspection(ctx, site, urls, day) {
  const outcome = await inspectSite(ctx, site, urls.slice(0, 1), day);
  if (outcome.unavailable) return { available: false, reason: outcome.unavailable };
  if (outcome.results.length === 0) return { available: false, reason: "search console error (urlInspection)" };
  return { available: true, reason: null };
}
