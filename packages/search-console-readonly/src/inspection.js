import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MAX_INSPECT_PER_SITE, settingsOf } from "./config.js";
import { isBudgetError } from "./deadline.js";
import { BUDGET_CLASS, errorClass, median } from "./util.js";

export const INSPECT_URL = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";
export const COVERAGE_CLASSES = ["crawled_not_indexed", "discovered_not_indexed", "blocked", "error", "other"];
export const STATE_KEEP_DAYS = 7;

const DAY_MS = 86400000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const caches = new WeakMap();
const pruned = new Set();

export class BudgetExhaustedError extends Error {
  constructor() {
    super("url inspection call budget reached");
    this.name = "BudgetExhaustedError";
    this.budgetExhausted = true;
  }
}

const shortHash = (value) => createHash("sha256").update(value).digest("hex").slice(0, 16);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value), "utf8");
  fs.renameSync(temp, file);
}

export const STATE_DIR_UNAVAILABLE = "state dir unavailable";

export class StateUnavailableError extends Error {
  constructor() {
    super(STATE_DIR_UNAVAILABLE);
    this.name = "StateUnavailableError";
    this.stateUnavailable = true;
  }
}

function claimSlot(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (let slot = 1; slot <= MAX_INSPECT_PER_SITE; slot++) {
      try {
        fs.closeSync(fs.openSync(path.join(dir, `slot-${slot}`), "wx"));
        return "ok";
      } catch (error) {
        if (error?.code !== "EEXIST") return "error";
      }
    }
  } catch {
    return "error";
  }
  return "full";
}

function pruneOldDays(siteDir, day) {
  if (pruned.has(siteDir)) return;
  pruned.add(siteDir);
  try {
    const cutoff = new Date(Date.parse(`${day}T00:00:00Z`) - STATE_KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);
    for (const name of fs.readdirSync(siteDir)) {
      if (DAY_PATTERN.test(name) && name < cutoff) fs.rmSync(path.join(siteDir, name), { recursive: true, force: true });
    }
  } catch {
    return;
  }
}

function cacheFor(ctx, siteUrl, day) {
  let all = caches.get(ctx);
  if (!all) {
    all = new Map();
    caches.set(ctx, all);
  }
  const key = `${siteUrl}|${day}`;
  let entry = all.get(key);
  if (!entry) {
    const { stateDir } = settingsOf(ctx.config);
    const siteDir = stateDir ? path.join(stateDir, "inspect", shortHash(siteUrl)) : null;
    entry = { results: new Map(), unavailable: null, calls: 0, dir: siteDir ? path.join(siteDir, day) : null };
    if (siteDir) pruneOldDays(siteDir, day);
    all.set(key, entry);
  }
  return entry;
}

function known(entry, url) {
  if (entry.results.has(url)) return entry.results.get(url);
  if (!entry.dir) return null;
  const stored = readJson(path.join(entry.dir, `result-${shortHash(url)}.json`));
  if (stored === null || typeof stored !== "object") return null;
  entry.results.set(url, stored);
  return stored;
}

function remember(entry, url, value) {
  entry.results.set(url, value);
  if (!entry.dir) return;
  try {
    writeJson(path.join(entry.dir, `result-${shortHash(url)}.json`), value);
  } catch {
    return;
  }
}

function unavailableReason(entry) {
  if (entry.unavailable) return entry.unavailable;
  if (!entry.dir) return null;
  const stored = readJson(path.join(entry.dir, "unavailable.json"));
  if (typeof stored?.reason !== "string") return null;
  entry.unavailable = stored.reason;
  return entry.unavailable;
}

function markUnavailable(entry, reason) {
  entry.unavailable = reason;
  if (!entry.dir) return;
  try {
    writeJson(path.join(entry.dir, "unavailable.json"), { reason });
  } catch {
    return;
  }
}

function takeSlot(entry) {
  if (entry.dir) return claimSlot(entry.dir);
  if (entry.calls >= MAX_INSPECT_PER_SITE) return "full";
  entry.calls += 1;
  return "ok";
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
  const entry = cacheFor(ctx, site.siteUrl, day);
  const list = urls.slice(0, MAX_INSPECT_PER_SITE);
  let stateUnavailable = false;
  let timeBudget = false;
  const onAttempt = () => {
    const slot = takeSlot(entry);
    if (slot === "error") throw new StateUnavailableError();
    if (slot === "full") throw new BudgetExhaustedError();
  };
  for (const url of list) {
    if (unavailableReason(entry)) break;
    if (known(entry, url)) continue;
    try {
      const data = await ctx.client.request("POST", INSPECT_URL, { inspectionUrl: url, siteUrl: site.siteUrl }, { retries: 0, onAttempt });
      remember(entry, url, summarizeInspection(data, ctx.now().getTime()) ?? { failed: true });
    } catch (error) {
      if (isBudgetError(error)) {
        timeBudget = true;
        break;
      }
      if (error?.stateUnavailable === true) {
        stateUnavailable = true;
        break;
      }
      if (error?.budgetExhausted === true) break;
      if (error?.status === 401 || error?.status === 403 || error?.status === 429) {
        markUnavailable(entry, errorClass(error, "urlInspection"));
        break;
      }
      remember(entry, url, { failed: true });
    }
  }
  const states = list.map((url) => known(entry, url));
  return {
    results: states.filter((state) => state && !state.failed),
    failed: states.filter((state) => state?.failed).length,
    unchecked: states.filter((state) => !state).length,
    unavailable: unavailableReason(entry) ?? (stateUnavailable ? STATE_DIR_UNAVAILABLE : null),
    ...(timeBudget ? { timeBudget: true } : {}),
  };
}

function point(day, value, completeness) {
  if (typeof value !== "number" || !Number.isFinite(value)) return { from: day, to: day, value: null, completeness: "unknown" };
  return { from: day, to: day, value, completeness };
}

export function unknownInspection(site, day) {
  const dims = { project: site.project };
  const empty = (metric, unit, dimensions = dims) => ({ metric, unit, dimensions, points: [point(day, null, "unknown")] });
  const series = [
    empty("inspected_urls", "urls"),
    empty("indexed_urls", "urls"),
    empty("indexed_ratio", "ratio"),
    empty("canonical_mismatch_urls", "urls"),
    empty("blocked_robots_urls", "urls"),
    empty("days_since_last_crawl_max", "days"),
    empty("days_since_last_crawl_p50", "days"),
  ];
  for (const coverageClass of COVERAGE_CLASSES) series.push(empty("not_indexed_urls", "urls", { ...dims, coverageClass }));
  return { series, notes: [] };
}

export async function collectInspection(ctx, site, urls, day, tally = { missed: 0 }) {
  const label = `${site.project} (${site.siteUrl})`;
  const outcome = await inspectSite(ctx, site, urls, day);
  const dims = { project: site.project };
  const notes = [];
  if (outcome.unavailable) {
    notes.push(`${label}: url inspection unavailable, ${outcome.unavailable}`);
  } else if (outcome.timeBudget) {
    tally.missed += 1;
  } else if (outcome.unchecked > 0) {
    notes.push(`${label}: url inspection call budget reached (${MAX_INSPECT_PER_SITE} calls per site per day), ${outcome.unchecked} URLs not inspected today`);
  }
  if (outcome.failed > 0) notes.push(`${label}: ${outcome.failed} URLs returned no index status today`);
  const results = outcome.results;
  const hasData = !outcome.unavailable && results.length > 0;
  const complete = outcome.failed === 0 && outcome.unchecked === 0 && !outcome.unavailable;
  const completeness = complete ? "complete" : "partial";
  const count = (predicate) => (hasData ? results.filter(predicate).length : null);
  const crawl = results.map((entry) => entry.daysSinceCrawl).filter((value) => value !== null);
  const single = (metric, unit, value) => ({ metric, unit, dimensions: dims, points: [point(day, value, completeness)] });
  const series = [
    single("inspected_urls", "urls", hasData ? results.length : null),
    single("indexed_urls", "urls", count((entry) => entry.indexed)),
    single("indexed_ratio", "ratio", hasData ? results.filter((entry) => entry.indexed).length / results.length : null),
    single("canonical_mismatch_urls", "urls", count((entry) => entry.canonicalMismatch)),
    single("blocked_robots_urls", "urls", count((entry) => entry.robotsBlocked)),
    single("days_since_last_crawl_max", "days", hasData && crawl.length > 0 ? Math.max(...crawl) : null),
    single("days_since_last_crawl_p50", "days", hasData ? median(crawl) : null),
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
  if (outcome.timeBudget) return { available: false, reason: BUDGET_CLASS, timeBudget: true };
  if (outcome.unchecked > 0) return { available: false, reason: "call budget reached (urlInspection)" };
  if (outcome.results.length === 0) return { available: false, reason: "search console error (urlInspection)" };
  return { available: true, reason: null };
}
