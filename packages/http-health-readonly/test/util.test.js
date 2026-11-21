import assert from "node:assert/strict";
import test from "node:test";
import {
  addDays,
  daysBetween,
  errorResult,
  localDay,
  messageOf,
  normalizeDay,
  parseRange,
  publicUrl,
  textResult,
  truncatedResult,
  utcDay,
  validateTimezone,
  zonedMidnight,
} from "../src/util.js";

test("results wrap data, errors and truncate oversized output", () => {
  assert.deepEqual(JSON.parse(textResult({ a: 1 }).content[0].text), { a: 1 });
  assert.equal(errorResult("boom").isError, true);
  assert.equal(errorResult("boom").content[0].text, "Error: boom");
  assert.ok(!truncatedResult({ a: 1 }).content[0].text.includes("TRUNCATED"));
  assert.match(truncatedResult({ a: "x".repeat(200) }, 50).content[0].text, /TRUNCATED/);
  assert.equal(messageOf(new Error("m")), "m");
  assert.equal(messageOf("plain"), "plain");
});

test("normalizeDay and parseRange validate ISO days", () => {
  assert.equal(normalizeDay("2026-11-05", "from"), "2026-11-05");
  assert.equal(normalizeDay("2026-11-05T10:00:00Z", "from"), "2026-11-05");
  assert.throws(() => normalizeDay("", "from"), /from is required/);
  assert.throws(() => normalizeDay(5, "from"), /from is required/);
  assert.throws(() => normalizeDay("2026-02-30", "to"), /Invalid to/);
  assert.throws(() => normalizeDay("garbage", "to"), /Invalid to/);
  assert.deepEqual(parseRange("2026-11-01", "2026-11-18"), { from: "2026-11-01", to: "2026-11-18" });
  assert.throws(() => parseRange("2026-11-18", "2026-11-01"), /before from/);
  assert.throws(() => parseRange("2025-01-01", "2026-11-01"), /maximum is 400/);
});

test("day arithmetic and timezone helpers", () => {
  assert.equal(addDays("2026-11-30", 1), "2026-12-01");
  assert.deepEqual(daysBetween("2026-11-29", "2026-12-01"), ["2026-11-29", "2026-11-30", "2026-12-01"]);
  assert.equal(validateTimezone("America/Sao_Paulo"), true);
  assert.equal(validateTimezone("Nope/Nope"), false);
  assert.equal(localDay(new Date("2026-11-18T02:00:00Z"), "America/Sao_Paulo"), "2026-11-17");
  assert.equal(utcDay(new Date("2026-11-18T23:59:59Z")), "2026-11-18");
});

test("zonedMidnight returns the local midnight instant, DST aware", () => {
  assert.equal(new Date(zonedMidnight("2026-11-18", "UTC")).toISOString(), "2026-11-18T00:00:00.000Z");
  assert.equal(new Date(zonedMidnight("2026-11-18", "America/Sao_Paulo")).toISOString(), "2026-11-18T03:00:00.000Z");
  assert.equal(new Date(zonedMidnight("2026-01-15", "Asia/Kolkata")).toISOString(), "2026-01-14T18:30:00.000Z");
  assert.equal(new Date(zonedMidnight("2026-03-08", "America/New_York")).toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(new Date(zonedMidnight("2026-03-09", "America/New_York")).toISOString(), "2026-03-09T04:00:00.000Z");
});

test("publicUrl drops the query string and fragment", () => {
  assert.equal(publicUrl("https://a.example.test/x/y?token=abc#f"), "https://a.example.test/x/y");
});
