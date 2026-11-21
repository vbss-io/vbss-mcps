import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MIN_IMPRESSIONS,
  loadConfig,
  MAX_BRAND_REGEX_LENGTH,
  parseBrandRegexes,
  parseInspectUrls,
  parsePageGroups,
  settingsOf,
  siteKey,
  validateBrandRegex,
} from "../src/config.js";
import { compileGlob, createGlobMatcher, MAX_GLOB_LENGTH } from "../src/glob.js";
import { MAX_REDACTED_LENGTH, pagePath, redactQuery, resolveQueryTextMode, stripPageUrl } from "../src/pii.js";
import { countOf, errorClass, int64Of, median, numberOf, positionOf, ratioOf, sortedDimensions } from "../src/util.js";

const SITES = [
  { siteUrl: "https://www.acme.test/", project: "acme-site" },
  { siteUrl: "sc-domain:globex.test", project: "globex-app" },
];
const BASE = { GOOGLE_APPLICATION_CREDENTIALS: "/k", GSC_SITES: "https://www.acme.test/|acme-site,sc-domain:globex.test|globex-app" };

test("defaults keep the base behaviour and enable no new feature", () => {
  const config = loadConfig(BASE);
  assert.equal(config.features.size, 0);
  assert.deepEqual(config.types, []);
  assert.equal(config.pageGroups.size, 0);
  assert.equal(config.brandRegexes.size, 0);
  assert.equal(config.inspectUrls.size, 0);
  assert.equal(config.minImpressions, DEFAULT_MIN_IMPRESSIONS);
  assert.equal(config.moverMinClicks, 5);
  assert.equal(config.allowRawQueries, false);
});

test("settingsOf fills defaults for a hand built config", () => {
  const settings = settingsOf({ sites: SITES });
  assert.equal(settings.features.size, 0);
  assert.deepEqual(settings.types, []);
  assert.equal(settings.minImpressions, 50);
  assert.equal(settings.moverMinClicks, 5);
  assert.equal(settings.allowRawQueries, false);
  assert.equal(settings.pageGroups.size, 0);
});

test("GSC_SNAPSHOT_FEATURES selects, disables and validates features", () => {
  assert.deepEqual([...loadConfig({ ...BASE, GSC_SNAPSHOT_FEATURES: "devices, sitemaps" }).features], ["devices", "sitemaps"]);
  assert.equal(loadConfig({ ...BASE, GSC_SNAPSHOT_FEATURES: "none" }).features.size, 0);
  assert.throws(() => loadConfig({ ...BASE, GSC_SNAPSHOT_FEATURES: "devices,nope" }), /unknown feature "nope"/);
});

test("GSC_TYPES accepts search types once each and rejects unknown ones", () => {
  assert.deepEqual(loadConfig({ ...BASE, GSC_TYPES: "image, video,image" }).types, ["image", "video"]);
  assert.throws(() => loadConfig({ ...BASE, GSC_TYPES: "podcast" }), /unknown search type "podcast"/);
});

test("numeric settings are validated and the raw switch only accepts 1", () => {
  const config = loadConfig({ ...BASE, GSC_MIN_IMPRESSIONS: "120", GSC_MOVER_MIN_CLICKS: "9", GSC_ALLOW_RAW_QUERIES: "1" });
  assert.equal(config.minImpressions, 120);
  assert.equal(config.moverMinClicks, 9);
  assert.equal(config.allowRawQueries, true);
  assert.equal(loadConfig({ ...BASE, GSC_ALLOW_RAW_QUERIES: "true" }).allowRawQueries, false);
  assert.throws(() => loadConfig({ ...BASE, GSC_MIN_IMPRESSIONS: "0" }), /GSC_MIN_IMPRESSIONS must be a positive integer/);
  assert.throws(() => loadConfig({ ...BASE, GSC_MOVER_MIN_CLICKS: "abc" }), /GSC_MOVER_MIN_CLICKS must be a positive integer/);
});

test("GSC_PAGE_GROUPS parses glob groups per project", () => {
  const groups = parsePageGroups("acme-site:game=/games/*; ACME-SITE:home=/,/index ;globex-app:blog=/blog/**", SITES);
  assert.deepEqual(groups.get("acme-site").map((group) => [group.name, group.globs]), [
    ["game", ["/games/*"]],
    ["home", ["/", "/index"]],
  ]);
  assert.equal(groups.get("acme-site")[0].matches("/games/zelda"), true);
  assert.equal(groups.get("acme-site")[0].matches("/games/zelda/extra"), false);
  assert.equal(groups.get("globex-app")[0].matches("/blog/a/b"), true);
  assert.equal(parsePageGroups("", SITES).size, 0);
  assert.equal(loadConfig({ ...BASE, GSC_PAGE_GROUPS: "acme-site:game=/g/*" }).pageGroups.get("acme-site").length, 1);
});

test("GSC_PAGE_GROUPS rejects malformed entries and regex syntax at startup", () => {
  assert.throws(() => parsePageGroups("acme-site", SITES), /must be project:name=glob/);
  assert.throws(() => parsePageGroups("acme-site=x:y", SITES), /must be project:name=glob/);
  assert.throws(() => parsePageGroups("nope:game=/", SITES), /project "nope" which is not in GSC_SITES/);
  assert.throws(() => parsePageGroups("acme-site:other=/", SITES), /group name "other" is invalid/);
  assert.throws(() => parsePageGroups("acme-site:bad name=/", SITES), /group name "bad name" is invalid/);
  assert.throws(() => parsePageGroups("acme-site:game=/a;acme-site:game=/b", SITES), /more than once/);
  assert.throws(() => parsePageGroups("acme-site:game=", SITES), /empty glob/);
  assert.throws(() => parsePageGroups("acme-site:game=games/*", SITES), /must start with \//);
  assert.throws(() => parsePageGroups("acme-site:game=/games/(a|b)+", SITES), /unsupported character/);
  assert.throws(() => parsePageGroups("acme-site:game=/games/[a-z]", SITES), /unsupported character/);
  assert.throws(() => parsePageGroups("acme-site:game=/games/a**", SITES), /whole path segment/);
});

test("glob matching: * stays in a segment, ** crosses segments, literals are exact", () => {
  const match = (glob, path) => createGlobMatcher([glob], "g")(path);
  assert.equal(match("/", "/"), true);
  assert.equal(match("/", "/a"), false);
  assert.equal(match("/games/*", "/games/zelda"), true);
  assert.equal(match("/games/*", "/games/zelda/dlc"), false);
  assert.equal(match("/games/*", "/games"), false);
  assert.equal(match("/games/**", "/games"), true);
  assert.equal(match("/games/**", "/games/a/b/c"), true);
  assert.equal(match("/**/edit", "/a/b/edit"), true);
  assert.equal(match("/**/edit", "/edit"), true);
  assert.equal(match("/**/edit", "/a/b/edit/x"), false);
  assert.equal(match("/a/**/**/z", "/a/x/y/z"), true);
  assert.equal(match("/g-*-x", "/g-1-x"), true);
  assert.equal(match("/g-*-x", "/g-1-y"), false);
  assert.equal(match("/*a*b*", "/xxaxxbxx"), true);
  assert.equal(match("/*a*b*", "/xxbxxaxx"), false);
  assert.equal(match("/(a+)+$", "/(a+)+$"), true);
  assert.equal(match("/Games", "/games"), false);
  assert.equal(createGlobMatcher(["/a", "/b/*"], "g")("/b/c"), true);
  assert.equal(createGlobMatcher(["/a"], "g")(undefined), false);
  assert.throws(() => createGlobMatcher([], "g"), /at least one glob/);
  assert.throws(() => createGlobMatcher(Array.from({ length: 21 }, (_, index) => `/a${index}`), "g"), /more than 20 globs/);
  assert.throws(() => compileGlob(`/${"a".repeat(MAX_GLOB_LENGTH)}`, "g"), /longer than 200/);
});

test("glob matching stays fast on very long paths and adversarial globs", () => {
  const started = process.hrtime.bigint();
  const longSegment = `/${"a".repeat(200000)}!`;
  const manySegments = `${"/a".repeat(50000)}/b`;
  const adversarial = ["/*a*a*a*a*a*a*a*a*b", "/**/a/**/a/**/a/**/c", "/(a+)+$", "/a*a*a*a*a*a*a*a*a*a*c"];
  const matcher = createGlobMatcher(adversarial, "g");
  assert.equal(matcher(longSegment), false);
  assert.equal(matcher(manySegments), false);
  assert.equal(matcher(`/${"a".repeat(1000)}`), false);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 2000, `took ${elapsedMs}ms`);
});

test("GSC_BRAND_REGEX_<SITEKEY> maps to projects, is never compiled locally and only length and shape are checked", () => {
  assert.equal(siteKey("acme-site"), "ACME_SITE");
  assert.equal(siteKey("Globex App.v2"), "GLOBEX_APP_V2");
  const brands = parseBrandRegexes({ GSC_BRAND_REGEX_ACME_SITE: "(?i)acme|acmé", GSC_BRAND_REGEX_GLOBEX_APP: "  ", OTHER: "x" }, SITES);
  assert.equal(brands.get("acme-site"), "(?i)acme|acmé");
  assert.equal(brands.has("globex-app"), false);
  assert.equal(parseBrandRegexes({ GSC_BRAND_REGEX_ACME_SITE: "(a+)+$" }, SITES).get("acme-site"), "(a+)+$");
  assert.equal(parseBrandRegexes({ GSC_BRAND_REGEX_ACME_SITE: "a".repeat(MAX_BRAND_REGEX_LENGTH) }, SITES).size, 1);
  assert.throws(() => parseBrandRegexes({ GSC_BRAND_REGEX_NOPE: "x" }, SITES), /does not match any project.*GSC_BRAND_REGEX_ACME_SITE/);
  assert.throws(() => parseBrandRegexes({ GSC_BRAND_REGEX_ACME_SITE: "a".repeat(MAX_BRAND_REGEX_LENGTH + 1) }, SITES), /longer than 200/);
  assert.throws(() => parseBrandRegexes({ GSC_BRAND_REGEX_ACME_SITE: "a\nb" }, SITES), /single line/);
  assert.throws(() => parseBrandRegexes({ GSC_BRAND_REGEX_ACME_SITE: "a\rb" }, SITES), /single line/);
  assert.throws(() => validateBrandRegex("", "x"), /x is empty/);
  assert.equal(loadConfig({ ...BASE, GSC_BRAND_REGEX_ACME_SITE: "acme" }).brandRegexes.get("acme-site"), "acme");
});

test("GSC_STATE_DIR must be absolute and defaults to unset", () => {
  assert.equal(loadConfig(BASE).stateDir, null);
  assert.equal(loadConfig({ ...BASE, GSC_STATE_DIR: process.cwd() }).stateDir, process.cwd());
  assert.throws(() => loadConfig({ ...BASE, GSC_STATE_DIR: "relative/dir" }), /GSC_STATE_DIR must be an absolute path/);
  assert.equal(settingsOf({ sites: SITES }).stateDir, null);
});

test("GSC_INSPECT_URLS assigns URLs to the longest matching property and enforces the per-site cap", () => {
  const urls = parseInspectUrls(
    "https://www.acme.test/a | https://www.acme.test/a | https://blog.globex.test/x|https://globex.test/y",
    SITES
  );
  assert.deepEqual(urls.get("https://www.acme.test/"), ["https://www.acme.test/a"]);
  assert.deepEqual(urls.get("sc-domain:globex.test"), ["https://blog.globex.test/x", "https://globex.test/y"]);
  assert.equal(parseInspectUrls("", SITES).size, 0);
  assert.throws(() => parseInspectUrls("https://evil.test/a", SITES), /not under any property/);
  assert.throws(() => parseInspectUrls("not a url", SITES), /absolute http\(s\) URLs/);
  assert.throws(() => parseInspectUrls("not-a-valid:%%", SITES), /absolute http\(s\) URLs/);
  const many = Array.from({ length: 21 }, (_, index) => `https://www.acme.test/p${index}`).join("|");
  assert.throws(() => parseInspectUrls(many, SITES), /more than 20 URLs for https:\/\/www\.acme\.test\//);
  const twenty = Array.from({ length: 20 }, (_, index) => `https://www.acme.test/p${index}`).join("|");
  assert.equal(parseInspectUrls(twenty, SITES).get("https://www.acme.test/").length, 20);
  assert.equal(loadConfig({ ...BASE, GSC_INSPECT_URLS: "https://www.acme.test/a" }).inspectUrls.size, 1);
});

test("an unparsable URL never matches a domain property", () => {
  assert.throws(() => parseInspectUrls("http://%/x", [{ siteUrl: "sc-domain:globex.test", project: "g" }]), /not under any property/);
});

test("stripPageUrl and pagePath drop query strings and fragments", () => {
  assert.equal(stripPageUrl("https://www.acme.test/p?id=7#top"), "https://www.acme.test/p");
  assert.equal(stripPageUrl("https://www.acme.test/p#frag"), "https://www.acme.test/p");
  assert.equal(stripPageUrl("https://www.acme.test/p"), "https://www.acme.test/p");
  assert.equal(stripPageUrl(undefined), "");
  assert.equal(pagePath("https://www.acme.test/games/zelda?x=1"), "/games/zelda");
  assert.equal(pagePath("relative/path?x=1"), "relative/path");
});

test("redactQuery drops personal data patterns and truncates long text", () => {
  assert.equal(redactQuery("best widgets"), "best widgets");
  assert.equal(redactQuery("x".repeat(200)).length, MAX_REDACTED_LENGTH);
  assert.equal(redactQuery("mail me jane@example.test"), null);
  assert.equal(redactQuery("see https://example.test/x"), null);
  assert.equal(redactQuery("www.example.test cheap"), null);
  assert.equal(redactQuery("order 1234567"), null);
  assert.equal(redactQuery("call +55 11 98765-4321"), null);
  assert.equal(redactQuery("windows 10 update"), "windows 10 update");
  assert.equal(redactQuery(undefined), "");
});

test("resolveQueryTextMode defaults to none and gates raw", () => {
  assert.equal(resolveQueryTextMode(undefined, false), "none");
  assert.equal(resolveQueryTextMode(null, false), "none");
  assert.equal(resolveQueryTextMode("redacted", false), "redacted");
  assert.equal(resolveQueryTextMode("raw", true), "raw");
  assert.throws(() => resolveQueryTextMode("raw", false), /GSC_ALLOW_RAW_QUERIES=1/);
  assert.throws(() => resolveQueryTextMode("full", true), /queryText must be one of/);
});

test("util helpers classify errors without free text and compute medians", () => {
  assert.equal(errorClass({ status: null }, "sitemaps"), "network error (sitemaps)");
  assert.equal(errorClass({}, "sitemaps"), "network error (sitemaps)");
  assert.equal(errorClass({ status: 404 }, "sitemaps"), "not found (sitemaps)");
  assert.equal(errorClass({ status: 403 }, "urlInspection"), "permission denied (urlInspection)");
  assert.equal(errorClass({ status: 401 }, "x"), "permission denied (x)");
  assert.equal(errorClass({ status: 429 }, "x"), "rate limited (x)");
  assert.equal(errorClass({ status: 503 }, "x"), "search console error 503 (x)");
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(numberOf(12), 12);
  for (const bad of ["12", "", "x", NaN, Infinity, -Infinity, null, undefined, {}, [], true]) assert.equal(numberOf(bad), null, String(bad));
  assert.equal(countOf(0), 0);
  assert.equal(countOf(-1), null);
  assert.equal(ratioOf(0.5), 0.5);
  assert.equal(ratioOf(1.01), null);
  assert.equal(ratioOf(-0.1), null);
  assert.equal(positionOf(1), 1);
  assert.equal(positionOf(0.5), null);
  assert.equal(int64Of("120"), 120);
  assert.equal(int64Of(7), 7);
  for (const bad of ["-1", "1.5", "1e3", "x", "1234567890123456", 1.5, -2, null, undefined, {}]) assert.equal(int64Of(bad), null, String(bad));
  assert.equal(sortedDimensions({ b: "2", a: "1" }), '{"a":"1","b":"2"}');
});
