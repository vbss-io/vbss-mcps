import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, formatDay, isPartialWindow, monthWindows, parseDay, parseRange, todayIn, validateTimeZone } from "../src/dates.js";
import { loadConfig, SCOPE } from "../src/config.js";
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

test("loadConfig parses properties, project names and the channel flag", () => {
  const config = loadConfig({
    GOOGLE_APPLICATION_CREDENTIALS: " /secure/sa.json ",
    GA4_PROPERTIES: "123456789:acme-site, properties/987654321:Globex App ,",
    GA4_SNAPSHOT_CHANNELS: "TRUE",
  });
  assert.equal(config.credentialsPath, "/secure/sa.json");
  assert.deepEqual(config.properties, [
    { id: "123456789", project: "acme-site" },
    { id: "987654321", project: "Globex App" },
  ]);
  assert.equal(config.snapshotChannels, true);
  assert.equal(loadConfig({ GOOGLE_APPLICATION_CREDENTIALS: "/k", GA4_PROPERTIES: "1:a" }).snapshotChannels, false);
  assert.equal(SCOPE, "https://www.googleapis.com/auth/analytics.readonly");
});

test("loadConfig rejects missing or malformed settings", () => {
  const base = { GOOGLE_APPLICATION_CREDENTIALS: "/k", GA4_PROPERTIES: "1:a" };
  assert.throws(() => loadConfig({ GA4_PROPERTIES: "1:a" }), /GOOGLE_APPLICATION_CREDENTIALS is required/);
  assert.throws(() => loadConfig({ GOOGLE_APPLICATION_CREDENTIALS: "/k" }), /GA4_PROPERTIES is required/);
  assert.throws(() => loadConfig({ ...base, GA4_PROPERTIES: " , " }), /GA4_PROPERTIES is required/);
  assert.throws(() => loadConfig({ ...base, GA4_PROPERTIES: "123" }), /must be propertyId:project/);
  assert.throws(() => loadConfig({ ...base, GA4_PROPERTIES: "abc:site" }), /invalid numeric property id/);
  assert.throws(() => loadConfig({ ...base, GA4_PROPERTIES: "1:" }), /invalid project name/);
  assert.throws(() => loadConfig({ ...base, GA4_PROPERTIES: "1:a,1:b" }), /property 1 more than once/);
  assert.throws(() => loadConfig({ ...base, GA4_PROPERTIES: "1:a,2:A" }), /project "A" more than once/);
});

test("todayIn computes the calendar day of an instant in a time zone", () => {
  const instant = new Date("2026-11-18T01:30:00Z");
  assert.equal(todayIn(instant, "UTC"), "2026-11-18");
  assert.equal(todayIn(instant, "America/Sao_Paulo"), "2026-11-17");
  assert.equal(todayIn(new Date("2026-11-18T23:30:00Z"), "Pacific/Auckland"), "2026-11-19");
  assert.equal(todayIn(new Date("2026-12-31T23:30:00Z"), "Asia/Tokyo"), "2027-01-01");
});

test("validateTimeZone defaults to UTC and rejects anything that is not an IANA zone", () => {
  assert.equal(validateTimeZone(undefined), "UTC");
  assert.equal(validateTimeZone("  "), "UTC");
  assert.equal(validateTimeZone(" America/Sao_Paulo "), "America/Sao_Paulo");
  assert.throws(() => validateTimeZone("Mars/Olympus"), /GA4_TIMEZONE "Mars\/Olympus" is not a valid IANA time zone/);
  assert.throws(() => validateTimeZone("+03:00"), /not a valid IANA time zone/);
  assert.throws(() => validateTimeZone("-0300"), /not a valid IANA time zone/);
});

test("loadConfig reads GA4_TIMEZONE with UTC as the default and rejects invalid zones", () => {
  const base = { GOOGLE_APPLICATION_CREDENTIALS: "/k", GA4_PROPERTIES: "1:a" };
  assert.equal(loadConfig(base).timezone, "UTC");
  assert.equal(loadConfig({ ...base, GA4_TIMEZONE: "America/Sao_Paulo" }).timezone, "America/Sao_Paulo");
  assert.throws(() => loadConfig({ ...base, GA4_TIMEZONE: "Nowhere/City" }), /GA4_TIMEZONE/);
});
