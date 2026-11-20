import assert from "node:assert/strict";
import test from "node:test";
import {
  addDays,
  daysBetween,
  errorResult,
  localDay,
  localHour,
  messageOf,
  normalizeDay,
  parseRange,
  pick,
  redact,
  sanitizeRow,
  stripUrl,
  textResult,
  toNumber,
  truncatedResult,
  utcDay,
  validateTimezone,
} from "../src/util.js";

test("textResult and errorResult shape", () => {
  assert.equal(JSON.parse(textResult({ a: 1 }).content[0].text).a, 1);
  const error = errorResult("boom");
  assert.equal(error.isError, true);
  assert.match(error.content[0].text, /Error: boom/);
});

test("truncatedResult truncates long output", () => {
  assert.doesNotMatch(truncatedResult({ a: 1 }).content[0].text, /TRUNCATED/);
  assert.match(truncatedResult({ a: "x".repeat(200) }, 50).content[0].text, /TRUNCATED/);
});

test("redact replaces secrets and bearer tokens, ignoring short secrets", () => {
  const text = redact("failed with secret-token-9999 and Bearer abc.def-123 ab", ["secret-token-9999", "ab", null]);
  assert.doesNotMatch(text, /secret-token-9999/);
  assert.doesNotMatch(text, /abc\.def/);
  assert.match(text, /ab$/);
  assert.match(text, /\[REDACTED\]/);
});

test("messageOf handles errors and plain values", () => {
  assert.equal(messageOf(new Error("x secret-1234"), ["secret-1234"]), "x [REDACTED]");
  assert.equal(messageOf("plain"), "plain");
});

test("normalizeDay and parseRange validate input", () => {
  assert.equal(normalizeDay("2026-11-05T10:00:00Z", "from"), "2026-11-05");
  assert.throws(() => normalizeDay("", "from"), /from is required/);
  assert.throws(() => normalizeDay(5, "from"), /from is required/);
  assert.throws(() => normalizeDay("2026-02-31", "to"), /Invalid to/);
  assert.deepEqual(parseRange("2026-11-01", "2026-11-03"), { from: "2026-11-01", to: "2026-11-03" });
  assert.throws(() => parseRange("2026-11-03", "2026-11-01"), /before from/);
  assert.throws(() => parseRange("2025-01-01", "2026-11-01"), /maximum is 400/);
});

test("addDays and daysBetween", () => {
  assert.equal(addDays("2026-11-01", -1), "2026-10-31");
  assert.deepEqual(daysBetween("2026-11-29", "2026-12-01"), ["2026-11-29", "2026-11-30", "2026-12-01"]);
});

test("timezone helpers", () => {
  assert.equal(validateTimezone("America/Sao_Paulo"), true);
  assert.equal(validateTimezone("Nope/Zone"), false);
  const date = new Date("2026-11-19T01:00:00Z");
  assert.equal(localDay(date, "America/Sao_Paulo"), "2026-11-18");
  assert.equal(localDay(date, "UTC"), "2026-11-19");
  assert.equal(utcDay(date), "2026-11-19");
});

test("toNumber converts numeric strings only", () => {
  assert.equal(toNumber("12"), 12);
  assert.equal(toNumber(" 1.5 "), 1.5);
  assert.equal(toNumber("-3"), -3);
  assert.equal(toNumber(4), 4);
  assert.equal(toNumber(Infinity), null);
  assert.equal(toNumber("12abc"), null);
  assert.equal(toNumber(null), null);
});

test("stripUrl removes query and fragment", () => {
  assert.equal(stripUrl("https://a.test/p?x=1#h"), "https://a.test/p");
  assert.equal(stripUrl("/path#frag?q"), "/path");
  assert.equal(stripUrl("https://a.test/p"), "https://a.test/p");
});

test("sanitizeRow converts numbers, strips URLs, drops titles", () => {
  const row = sanitizeRow({
    totalSessionCount: "10",
    ratio: 1.5,
    bad: Infinity,
    Device: "PC",
    URL: "https://a.test/x?token=1",
    referrer: "https://b.test/y?z=2#f",
    pageTitle: "Jane",
    flag: true,
    nothing: null,
    nested: { a: 1 },
  });
  assert.deepEqual(row, {
    totalSessionCount: 10,
    ratio: 1.5,
    bad: null,
    Device: "PC",
    URL: "https://a.test/x",
    referrer: "https://b.test/y",
    flag: true,
    nothing: null,
  });
  assert.deepEqual(sanitizeRow(null), {});
});

test("sanitizeRow strips query and fragment from any host-like or path-like value", () => {
  const row = sanitizeRow({
    Source: "a.test/p?token=zz",
    Campaign: "landing/page#section",
    Medium: "/checkout?order=1",
    Referrer: "?utm=1",
    Channel: "#top",
    Browser: "Chrome 119.0",
    OS: "Windows 10?",
    Device: "what? really",
    Other: "name.with.dots?x=1#y",
  });
  assert.deepEqual(row, {
    Source: "a.test/p",
    Campaign: "landing/page",
    Medium: "/checkout",
    Referrer: "",
    Channel: "",
    Browser: "Chrome 119.0",
    OS: "Windows 10?",
    Device: "what? really",
    Other: "name.with.dots",
  });
});

test("localHour follows the timezone", () => {
  const date = new Date("2026-11-18T05:30:00Z");
  assert.equal(localHour(date, "UTC"), 5);
  assert.equal(localHour(date, "America/Sao_Paulo"), 2);
  assert.equal(localHour(new Date("2026-11-18T00:10:00Z"), "UTC"), 0);
});

test("pick is case-insensitive and tolerates missing rows", () => {
  assert.equal(pick({ TotalSessionCount: 3 }, "totalsessioncount"), 3);
  assert.equal(pick({ a: 1 }, "b"), undefined);
  assert.equal(pick(undefined, "a"), undefined);
});
