import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, formatDay, isPartialWindow, monthWindows, parseDay, parseRange } from "../src/dates.js";
import { loadConfig, normalizeSiteUrl, SCOPE } from "../src/config.js";
import { compareStrings, errorResult, messageOf, redactSecrets, sha256, textResult, truncatedResult } from "../src/util.js";

test("parseDay accepts dates and ISO datetimes and rejects invalid ones", () => {
  assert.equal(formatDay(parseDay("2026-10-01", "from")), "2026-10-01");
  assert.equal(formatDay(parseDay("2026-10-01T10:00:00Z", "from")), "2026-10-01");
  assert.throws(() => parseDay("10/01/2026", "from"), /from must be an ISO date/);
  assert.throws(() => parseDay("2026-02-31", "to"), /to is not a valid calendar date/);
  assert.throws(() => parseDay(undefined, "to"), /to must be an ISO date/);
});

test("parseRange validates order and the optional span", () => {
  const { fromDate, toDate } = parseRange("2026-10-01", "2026-10-31");
  assert.equal(formatDay(fromDate), "2026-10-01");
  assert.equal(formatDay(toDate), "2026-10-31");
  assert.throws(() => parseRange("2026-10-31", "2026-10-01"), /before from/);
  assert.throws(() => parseRange("2026-01-01", "2026-12-31", { maxDays: 30 }), /spans 365 days, the maximum is 30/);
  assert.doesNotThrow(() => parseRange("2026-01-01", "2026-01-30", { maxDays: 30 }));
});

test("addDays moves across month boundaries", () => {
  assert.equal(formatDay(addDays(new Date("2026-11-01T00:00:00Z"), -1)), "2026-10-31");
});

test("monthWindows clips the first and last month and crosses years", () => {
  const windows = monthWindows(new Date("2026-11-15T00:00:00Z"), new Date("2027-01-10T00:00:00Z"));
  assert.deepEqual(
    windows.map((w) => [w.key, w.from, w.to, w.calendarStart, w.calendarEnd]),
    [
      ["2026-11", "2026-11-15", "2026-11-30", "2026-11-01", "2026-11-30"],
      ["2026-12", "2026-12-01", "2026-12-31", "2026-12-01", "2026-12-31"],
      ["2027-01", "2027-01-01", "2027-01-10", "2027-01-01", "2027-01-31"],
    ]
  );
});

test("isPartialWindow honours clipping and the lag", () => {
  const full = { from: "2026-10-01", to: "2026-10-31", calendarStart: "2026-10-01", calendarEnd: "2026-10-31" };
  assert.equal(isPartialWindow(full, "2026-11-18", 3), false);
  assert.equal(isPartialWindow(full, "2026-11-02", 3), true);
  assert.equal(isPartialWindow(full, "2026-11-04", 3), false);
  assert.equal(isPartialWindow({ ...full, from: "2026-10-05" }, "2026-11-18", 3), true);
  assert.equal(isPartialWindow({ ...full, to: "2026-10-20" }, "2026-11-18", 3), true);
});

test("redactSecrets masks known secrets, PEM blocks, JWTs and tokens", () => {
  const known = "supersecretvalue-123";
  const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJ4In0.c2lnbmF0dXJl";
  const text = redactSecrets(
    `a ${known} b ${jwt} c ya29.abc-def_ghi d Bearer abc.def e -----BEGIN PRIVATE KEY-----\nAAA\n-----END PRIVATE KEY----- f -----BEGIN PRIVATE KEY-----\nDANGLING`,
    [known, "short", null]
  );
  assert.ok(!text.includes(known));
  assert.ok(!text.includes("eyJ"));
  assert.ok(!text.includes("ya29"));
  assert.ok(!text.includes("abc.def"));
  assert.ok(!text.includes("AAA"));
  assert.ok(!text.includes("DANGLING"));
});

test("redactSecrets masks the JSON escaped form of a multi line secret", () => {
  const secret = "line-one-of-the-key\nline-two-of-the-key";
  const escaped = JSON.stringify(secret).slice(1, -1);
  assert.ok(!redactSecrets(`raw ${escaped} tail`, [secret]).includes("line-one"));
  assert.ok(!redactSecrets(`raw ${secret} tail`, [secret]).includes("line-one"));
});

test("result helpers shape MCP content", () => {
  assert.deepEqual(JSON.parse(textResult({ a: 1 }).content[0].text), { a: 1 });
  const error = errorResult("bad");
  assert.equal(error.isError, true);
  assert.equal(error.content[0].text, "Error: bad");
  assert.equal(truncatedResult({ a: 1 }).content[0].text.includes("TRUNCATED"), false);
  assert.match(truncatedResult({ a: "x".repeat(200) }, 50).content[0].text, /TRUNCATED/);
  assert.equal(messageOf(new Error("m")), "m");
  assert.equal(messageOf("plain"), "plain");
  assert.equal(sha256("a").length, 64);
  assert.equal(compareStrings("a", "b"), -1);
  assert.equal(compareStrings("b", "a"), 1);
  assert.equal(compareStrings("a", "a"), 0);
});

test("loadConfig parses sites, project names and the scope", () => {
  const config = loadConfig({
    GOOGLE_APPLICATION_CREDENTIALS: " /secure/sa.json ",
    GSC_SITES: "https://www.acme.test/|acme-site, sc-domain:globex.test|Globex App ,",
  });
  assert.equal(config.credentialsPath, "/secure/sa.json");
  assert.deepEqual(config.sites, [
    { siteUrl: "https://www.acme.test/", project: "acme-site" },
    { siteUrl: "sc-domain:globex.test", project: "Globex App" },
  ]);
  assert.equal(SCOPE, "https://www.googleapis.com/auth/webmasters.readonly");
});

test("loadConfig rejects missing or malformed settings", () => {
  const base = { GOOGLE_APPLICATION_CREDENTIALS: "/k", GSC_SITES: "https://a.test/|a" };
  assert.throws(() => loadConfig({ GSC_SITES: "https://a.test/|a" }), /GOOGLE_APPLICATION_CREDENTIALS is required/);
  assert.throws(() => loadConfig({ GOOGLE_APPLICATION_CREDENTIALS: "/k" }), /GSC_SITES is required/);
  assert.throws(() => loadConfig({ ...base, GSC_SITES: " , " }), /GSC_SITES is required/);
  assert.throws(() => loadConfig({ ...base, GSC_SITES: "https://a.test/" }), /must be siteUrl\|project/);
  assert.throws(() => loadConfig({ ...base, GSC_SITES: "ftp://a.test/|a" }), /invalid siteUrl/);
  assert.throws(() => loadConfig({ ...base, GSC_SITES: "https://a.test/|" }), /invalid project name/);
  assert.throws(() => loadConfig({ ...base, GSC_SITES: "https://a.test/|a,https://a.test/|b" }), /site https:\/\/a\.test\/ more than once/);
  assert.throws(() => loadConfig({ ...base, GSC_SITES: "https://a.test/|a,https://b.test/|A" }), /project "A" more than once/);
});

test("loadConfig normalises URL-prefix sites to end with a slash and keeps domain properties", () => {
  const config = loadConfig({
    GOOGLE_APPLICATION_CREDENTIALS: "/k",
    GSC_SITES: "https://acme.test|a, https://www.globex.test/blog|b, http://initech.test/|c, sc-domain:umbrella.test|d",
  });
  assert.deepEqual(
    config.sites.map((site) => site.siteUrl),
    ["https://acme.test/", "https://www.globex.test/blog/", "http://initech.test/", "sc-domain:umbrella.test"]
  );
  assert.throws(
    () => loadConfig({ GOOGLE_APPLICATION_CREDENTIALS: "/k", GSC_SITES: "https://a.test|a,https://a.test/|b" }),
    /site https:\/\/a\.test\/ more than once/
  );
});

test("normalizeSiteUrl appends the slash only to URL prefixes", () => {
  assert.equal(normalizeSiteUrl("https://acme.test"), "https://acme.test/");
  assert.equal(normalizeSiteUrl(" https://acme.test/ "), "https://acme.test/");
  assert.equal(normalizeSiteUrl("sc-domain:acme.test"), "sc-domain:acme.test");
  assert.equal(normalizeSiteUrl(undefined), "/");
});
