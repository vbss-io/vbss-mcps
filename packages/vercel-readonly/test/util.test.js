import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultSleep,
  errorResult,
  isPartialWindow,
  describeError,
  InputError,
  monthWindows,
  normalizeDay,
  parseRange,
  parseRetryAfter,
  redact,
  REDACTED,
  textResult,
  truncatedResult,
  withRetry,
} from "../src/util.js";

test("textResult and errorResult wrap content", () => {
  assert.deepEqual(JSON.parse(textResult({ a: 1 }).content[0].text), { a: 1 });
  const failure = errorResult("boom");
  assert.equal(failure.isError, true);
  assert.equal(failure.content[0].text, "Error: boom");
});

test("truncatedResult keeps small output and truncates large output", () => {
  assert.deepEqual(JSON.parse(truncatedResult({ a: 1 }).content[0].text), { a: 1 });
  const big = truncatedResult({ text: "x".repeat(200) }, 50);
  assert.match(big.content[0].text, /TRUNCATED/);
});

test("redact removes secrets and bearer tokens but ignores short secrets", () => {
  const text = "failed with abcd1234secret and Authorization: Bearer zzz.yyy-123 at ab";
  const output = redact(text, ["abcd1234secret", "ab", null]);
  assert.ok(!output.includes("abcd1234secret"));
  assert.ok(!output.includes("zzz.yyy-123"));
  assert.ok(output.includes(`Bearer ${REDACTED}`));
  assert.ok(output.includes(" at ab"));
});

test("describeError keeps class and input messages, redacts secrets and hides every other error text", () => {
  assert.equal(describeError(new InputError("bad tokenvalue1"), "x", ["tokenvalue1"]), `bad ${REDACTED}`);
  const api = new Error("HTTP 403: permission denied");
  api.name = "VercelApiError";
  assert.equal(describeError(api, "x"), "HTTP 403: permission denied");
  assert.equal(describeError(new TypeError("Cannot read properties of null (reading 'id')"), "billing"), "unexpected response (billing)");
  assert.equal(describeError("plain"), "unexpected response (request)");
  assert.equal(describeError(null, "domains"), "unexpected response (domains)");
});

test("parseRetryAfter reads seconds, http dates and rejects garbage", () => {
  assert.equal(parseRetryAfter("3"), 3000);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter(undefined), null);
  assert.equal(parseRetryAfter(""), null);
  assert.equal(parseRetryAfter("soon"), null);
  const now = Date.parse("2026-11-18T12:00:00Z");
  assert.equal(parseRetryAfter("Wed, 18 Nov 2026 12:00:07 GMT", now), 7000);
  assert.equal(parseRetryAfter("Wed, 18 Nov 2026 11:00:00 GMT", now), 0);
});

test("withRetry retries 429 honoring retryAfterMs and then succeeds", async () => {
  const delays = [];
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error("slow down"), { status: 429, retryAfterMs: calls === 1 ? 1500 : undefined });
      return "ok";
    },
    { sleep: async (ms) => delays.push(ms) }
  );
  assert.equal(result, "ok");
  assert.deepEqual(delays, [1500, 10000]);
});

test("withRetry gives up after the retries and rethrows non-429 immediately", async () => {
  const delays = [];
  let calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        throw Object.assign(new Error("limit"), { status: 429, retryAfterMs: 999999 });
      },
      { retries: 1, sleep: async (ms) => delays.push(ms) }
    ),
    /limit/
  );
  assert.equal(calls, 2);
  assert.deepEqual(delays, [60000]);
  let other = 0;
  await assert.rejects(
    withRetry(async () => {
      other += 1;
      throw Object.assign(new Error("denied"), { status: 403 });
    }),
    /denied/
  );
  assert.equal(other, 1);
});

test("defaultSleep resolves", async () => {
  await defaultSleep(1);
});

test("normalizeDay accepts dates and ISO datetimes and rejects invalid values", () => {
  assert.equal(normalizeDay("2026-11-18", "from"), "2026-11-18");
  assert.equal(normalizeDay("2026-11-18T23:59:59.000Z", "to"), "2026-11-18");
  assert.throws(() => normalizeDay("", "from"), /from is required/);
  assert.throws(() => normalizeDay(undefined, "to"), /to is required/);
  assert.throws(() => normalizeDay("yesterday", "from"), /Invalid from/);
  assert.throws(() => normalizeDay("2026-02-30", "from"), /Invalid from/);
});

test("parseRange validates order and the maximum span", () => {
  assert.deepEqual(parseRange("2026-10-01", "2026-10-31"), { from: "2026-10-01", to: "2026-10-31" });
  assert.throws(() => parseRange("2026-10-31", "2026-10-01"), /before from/);
  assert.throws(() => parseRange("2025-01-01", "2026-11-18"), /maximum is 400/);
  assert.deepEqual(parseRange("2025-10-15", "2026-11-18"), { from: "2025-10-15", to: "2026-11-18" });
});

test("monthWindows splits across months and years and clips the edges", () => {
  const windows = monthWindows("2026-11-20", "2027-01-05");
  assert.deepEqual(
    windows.map((window) => [window.key, window.from, window.to]),
    [
      ["2026-11", "2026-11-20", "2026-11-30"],
      ["2026-12", "2026-12-01", "2026-12-31"],
      ["2027-01", "2027-01-01", "2027-01-05"],
    ]
  );
  assert.equal(windows[1].monthEnd, "2026-12-31");
});

test("isPartialWindow flags clipped windows and windows that include today", () => {
  const [full] = monthWindows("2026-10-01", "2026-10-31");
  assert.equal(isPartialWindow(full, "2026-11-18"), false);
  assert.equal(isPartialWindow(full, "2026-10-31"), true);
  const [clippedStart] = monthWindows("2026-10-05", "2026-10-31");
  assert.equal(isPartialWindow(clippedStart, "2026-11-18"), true);
  const [clippedEnd] = monthWindows("2026-10-01", "2026-10-20");
  assert.equal(isPartialWindow(clippedEnd, "2026-11-18"), true);
});
