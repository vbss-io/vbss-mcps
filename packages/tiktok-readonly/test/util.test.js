import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDays,
  defaultSleep,
  errorResult,
  isPartialWindow,
  localDay,
  messageOf,
  SafeError,
  monthWindows,
  normalizeDay,
  parseRange,
  parseRetryAfter,
  redact,
  REDACTED,
  textResult,
  truncatedResult,
  validateTimeZone,
  withRetry,
} from "../src/util.js";

test("result helpers shape MCP content and truncate long output", () => {
  assert.equal(JSON.parse(textResult({ a: 1 }).content[0].text).a, 1);
  assert.equal(errorResult("boom").isError, true);
  assert.equal(errorResult("boom").content[0].text, "Error: boom");
  assert.ok(!truncatedResult({ a: 1 }).content[0].text.includes("TRUNCATED"));
  assert.ok(truncatedResult({ text: "x".repeat(200) }, 50).content[0].text.includes("TRUNCATED"));
});

test("redact removes explicit secrets, bearer tokens, token shapes and form or json fields", () => {
  const secrets = ["super-secret-value"];
  const text =
    "failed super-secret-value Bearer act.abcdef123456 rft.zzzzzzzz1111 client_secret=hunter22 refresh_token=rft.q1w2e3r4 " +
    'code=abc*123 {"access_token":"act.leaky.token","other":"keep"}';
  const output = redact(text, secrets);
  for (const leaked of ["super-secret-value", "act.abcdef123456", "rft.zzzzzzzz1111", "hunter22", "rft.q1w2e3r4", "abc*123", "act.leaky.token"]) {
    assert.ok(!output.includes(leaked), `leaked ${leaked}`);
  }
  assert.ok(output.includes(REDACTED));
  assert.ok(output.includes('"other":"keep"'));
  assert.equal(redact("ab", ["ab"]), "ab");
  assert.equal(redact("plain", [null, 5]), "plain");
});

test("messageOf reads error messages and plain values", () => {
  assert.equal(messageOf(new SafeError("oops rft.abcdefgh123"), []), `oops ${REDACTED}`);
  assert.equal(messageOf(new Error("oops rft.abcdefgh123"), []), "unexpected error");
  assert.equal(messageOf("text"), "unexpected error");
  assert.equal(messageOf(undefined), "unexpected error");
  assert.equal(messageOf({ safe: true, message: 5 }), "unexpected error");
});

test("parseRetryAfter reads seconds, dates and invalid values", () => {
  assert.equal(parseRetryAfter("3"), 3000);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter(""), null);
  assert.equal(parseRetryAfter("soon"), null);
  assert.equal(parseRetryAfter("Wed, 18 Nov 2026 12:00:10 GMT", Date.parse("2026-11-18T12:00:00Z")), 10000);
  assert.equal(parseRetryAfter("Wed, 18 Nov 2026 11:00:00 GMT", Date.parse("2026-11-18T12:00:00Z")), 0);
});

test("withRetry retries retryable errors with the suggested or default delay and gives up after the retries", async () => {
  const delays = [];
  const sleep = async (ms) => delays.push(ms);
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("a"), { retryable: true, retryAfterMs: 1500 });
      if (calls === 2) throw Object.assign(new Error("b"), { retryable: true });
      return "done";
    },
    { sleep }
  );
  assert.equal(result, "done");
  assert.deepEqual(delays, [1500, 4000]);
  await assert.rejects(
    withRetry(async () => { throw Object.assign(new Error("c"), { retryable: true, retryAfterMs: 900000 }); }, { sleep }),
    /c/
  );
  assert.equal(delays.at(-1), 60000);
  await assert.rejects(withRetry(async () => { throw new Error("plain"); }, { sleep }), /plain/);
  await defaultSleep(1);
});

test("time zone helpers validate names and bucket days", () => {
  assert.equal(validateTimeZone("America/Sao_Paulo"), "America/Sao_Paulo");
  assert.throws(() => validateTimeZone("Mars/Base"), /TIKTOK_TIMEZONE/);
  assert.equal(localDay(new Date("2026-11-18T02:00:00Z"), "UTC"), "2026-11-18");
  assert.equal(localDay(new Date("2026-11-18T02:00:00Z"), "America/Sao_Paulo"), "2026-11-17");
});

test("date helpers parse ranges, month windows and partial windows", () => {
  assert.equal(normalizeDay("2026-11-18T10:00:00Z", "from"), "2026-11-18");
  assert.throws(() => normalizeDay("", "from"), /required/);
  assert.throws(() => normalizeDay(5, "from"), /required/);
  assert.throws(() => normalizeDay("2026-02-31", "from"), /Invalid from/);
  assert.deepEqual(parseRange("2026-10-01", "2026-11-18"), { from: "2026-10-01", to: "2026-11-18" });
  assert.throws(() => parseRange("2026-11-18", "2026-10-01"), /before from/);
  assert.throws(() => parseRange("2024-01-01", "2026-01-01"), /maximum/);
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
  const windows = monthWindows("2026-11-15", "2027-01-10");
  assert.deepEqual(windows.map((window) => window.key), ["2026-11", "2026-12", "2027-01"]);
  assert.equal(windows[0].from, "2026-11-15");
  assert.equal(windows[2].to, "2027-01-10");
  assert.equal(isPartialWindow(windows[1], "2027-02-01"), false);
  assert.equal(isPartialWindow(windows[0], "2027-02-01"), true);
  assert.equal(isPartialWindow(windows[1], "2026-12-31"), true);
});
