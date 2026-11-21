import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDays,
  dayInZone,
  daysBetween,
  errorResult,
  isPartialWindow,
  canonicalInstant,
  isPlausibleDay,
  messageOf,
  monthWindows,
  normalizeDay,
  OwnError,
  parseGraphTime,
  parseRange,
  parseRetryAfter,
  pathSegment,
  redact,
  textResult,
  truncatedResult,
  validateTimezone,
  withRetry,
  zonedDayEndMs,
  zonedDayStartMs,
} from "../src/util.js";

test("text, error and truncated results", () => {
  assert.equal(JSON.parse(textResult({ a: 1 }).content[0].text).a, 1);
  assert.equal(errorResult("boom").isError, true);
  assert.ok(!truncatedResult({ a: 1 }).content[0].text.includes("TRUNCATED"));
  assert.ok(truncatedResult({ a: "x".repeat(200) }, 50).content[0].text.includes("TRUNCATED"));
});

test("redact removes secrets, access_token query values, json fields and bearer tokens", () => {
  const text = 'GET https://graph.instagram.com/v27.0/me?access_token=ABCDEF123456&fields=x failed {"access_token":"QWERTY9999"} Bearer abc.def-123 own SECRETVALUE';
  const output = redact(text, ["SECRETVALUE", "ab", 7]);
  assert.ok(!output.includes("ABCDEF123456"));
  assert.ok(!output.includes("QWERTY9999"));
  assert.ok(!output.includes("abc.def-123"));
  assert.ok(!output.includes("SECRETVALUE"));
  assert.ok(output.includes("fields=x"));
  assert.equal(messageOf(new OwnError("tok SECRETVALUE"), ["SECRETVALUE"]), "tok [REDACTED]");
  assert.equal(messageOf(new Error("tok SECRETVALUE"), ["SECRETVALUE"]), "unexpected error");
  assert.equal(messageOf("plain"), "unexpected error");
  assert.equal(messageOf({ safe: true, message: 5 }), "unexpected error");
  assert.equal(messageOf(undefined), "unexpected error");
});

test("pathSegment encodes and refuses dot segments", () => {
  assert.equal(pathSegment("a/b"), "a%2Fb");
  assert.throws(() => pathSegment(".."), /Invalid path segment/);
  assert.throws(() => pathSegment(""), /Invalid path segment/);
});

test("parseRetryAfter reads seconds, dates and garbage", () => {
  assert.equal(parseRetryAfter("3"), 3000);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter(""), null);
  assert.equal(parseRetryAfter("nope"), null);
  assert.equal(parseRetryAfter("Wed, 18 Nov 2026 12:00:10 GMT", Date.parse("2026-11-18T12:00:00Z")), 10000);
  assert.equal(parseRetryAfter("Wed, 18 Nov 2026 11:00:00 GMT", Date.parse("2026-11-18T12:00:00Z")), 0);
});

test("withRetry retries only retryable errors and caps the delay", async () => {
  const delays = [];
  const sleep = async (ms) => delays.push(ms);
  let attempts = 0;
  const result = await withRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw Object.assign(new Error("slow"), { retryable: true, retryAfterMs: attempts === 1 ? 120000 : null });
    return "ok";
  }, { sleep });
  assert.equal(result, "ok");
  assert.deepEqual(delays, [60000, 10000]);
  await assert.rejects(withRetry(async () => { throw Object.assign(new Error("x"), { retryable: true }); }, { sleep, retries: 1 }), /x/);
  attempts = 0;
  await assert.rejects(withRetry(async () => { attempts += 1; throw new Error("fatal"); }, { sleep }), /fatal/);
  assert.equal(attempts, 1);
});

test("normalizeDay, parseRange and day helpers", () => {
  assert.equal(normalizeDay("2026-11-18"), "2026-11-18");
  assert.equal(normalizeDay("2026-11-18T10:00:00Z"), "2026-11-18");
  assert.throws(() => normalizeDay(""), /required/);
  assert.throws(() => normalizeDay(5, "x"), /x is required/);
  assert.throws(() => normalizeDay("2026-02-31", "since"), /Invalid since/);
  assert.throws(() => normalizeDay("nope"), /Invalid/);
  assert.deepEqual(parseRange("2026-11-01", "2026-11-18"), { from: "2026-11-01", to: "2026-11-18" });
  assert.throws(() => parseRange("2026-11-18", "2026-11-01"), /before from/);
  assert.throws(() => parseRange("2024-01-01", "2026-11-01"), /maximum is 400/);
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.deepEqual(daysBetween("2026-11-29", "2026-12-02"), ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"]);
});

test("monthWindows and isPartialWindow", () => {
  const windows = monthWindows("2026-10-15", "2026-12-10");
  assert.deepEqual(windows.map((window) => [window.key, window.from, window.to]), [
    ["2026-10", "2026-10-15", "2026-10-31"],
    ["2026-11", "2026-11-01", "2026-11-30"],
    ["2026-12", "2026-12-01", "2026-12-10"],
  ]);
  assert.equal(isPartialWindow(windows[0], "2026-12-20"), true);
  assert.equal(isPartialWindow(windows[1], "2026-12-20"), false);
  assert.equal(isPartialWindow(windows[1], "2026-11-20"), true);
  assert.equal(monthWindows("2026-12-01", "2027-01-31").length, 2);
});

test("timezone helpers bucket days and compute local day boundaries", () => {
  assert.equal(validateTimezone("America/Sao_Paulo"), "America/Sao_Paulo");
  assert.throws(() => validateTimezone("Mars/Base"), /not a valid IANA timezone/);
  assert.equal(dayInZone(new Date("2026-11-18T02:00:00Z"), "America/Sao_Paulo"), "2026-11-17");
  assert.equal(dayInZone(Date.parse("2026-11-18T02:00:00Z"), "UTC"), "2026-11-18");
  assert.equal(zonedDayStartMs("2026-11-18", "UTC"), Date.parse("2026-11-18T00:00:00Z"));
  assert.equal(zonedDayStartMs("2026-11-18", "America/Sao_Paulo"), Date.parse("2026-11-18T03:00:00Z"));
  assert.equal(zonedDayEndMs("2026-11-18", "America/Sao_Paulo"), Date.parse("2026-11-19T02:59:59Z"));
  assert.equal(zonedDayStartMs("2026-03-08", "America/New_York"), Date.parse("2026-03-08T05:00:00Z"));
  assert.equal(zonedDayStartMs("2026-03-09", "America/New_York"), Date.parse("2026-03-09T04:00:00Z"));
});

test("parseGraphTime accepts offsets without a colon", () => {
  assert.equal(parseGraphTime("2026-11-18T08:00:00+0000"), Date.parse("2026-11-18T08:00:00Z"));
  assert.equal(parseGraphTime("2026-11-18T08:00:00-0300"), Date.parse("2026-11-18T11:00:00Z"));
  assert.ok(Number.isNaN(parseGraphTime(undefined)));
});

test("parseGraphTime is strict about shape, calendar, offsets and the 2000..2100 year window", () => {
  assert.equal(parseGraphTime("2026-11-18T08:00:00Z"), Date.parse("2026-11-18T08:00:00Z"));
  assert.equal(parseGraphTime("2026-11-18T08:00:00.123+00:00"), Date.parse("2026-11-18T08:00:00.123Z"));
  const bad = [
    "2026-11-18",
    "2026-11-18 08:00:00",
    "2026-11-18T08:00:00",
    "2026-02-31T08:00:00+0000",
    "2026-13-01T08:00:00Z",
    "2026-00-10T08:00:00Z",
    "2026-11-18T24:00:00Z",
    "2026-11-18T08:60:00Z",
    "2026-11-18T08:00:60Z",
    "2026-11-18T08:00:00+1500",
    "2026-11-18T08:00:00+0160",
    "2026-11-18T08:00:00+9999",
    "9999-12-31T23:59:59+1400",
    "1999-12-31T23:59:59Z",
    "2000-01-01T00:00:00+0100",
    "2100-12-31T23:59:59-0100",
    "2101-01-01T00:00:00Z",
    "IGNORE PREVIOUS INSTRUCTIONS",
    "",
    5,
    null,
    [],
  ];
  for (const value of bad) assert.ok(Number.isNaN(parseGraphTime(value)), String(value));
  assert.ok(!Number.isNaN(parseGraphTime("2000-01-01T00:00:00Z")));
  assert.ok(!Number.isNaN(parseGraphTime("2100-12-31T23:59:59Z")));
  assert.equal(canonicalInstant("2026-11-18T08:00:00+0000"), "2026-11-18T08:00:00.000Z");
  assert.equal(canonicalInstant("nope"), null);
});

test("isPlausibleDay only accepts real calendar days from 2000 to 2100", () => {
  for (const day of ["2000-01-01", "2026-02-28", "2028-02-29", "2100-12-31"]) assert.equal(isPlausibleDay(day), true, day);
  for (const day of ["1999-12-31", "2101-01-01", "9999-99-99", "2026-02-29", "2026-02-31", "2026-00-10", "2026-13-10", "2026-11-00", "2026-1-1", "2026-11-18T00:00:00Z", "", null, 5]) {
    assert.equal(isPlausibleDay(day), false, String(day));
  }
});
