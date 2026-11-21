import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubApiError } from "../src/client.js";
import {
  REDACTED,
  addDays,
  dayEndMs,
  dayOf,
  dayStartMs,
  errorClass,
  errorResult,
  isPartialWindow,
  isSegment,
  isValidTimeZone,
  isoSeconds,
  median,
  messageOf,
  monthOf,
  monthWindows,
  nextLink,
  normalizeDay,
  parseRange,
  parseRetryAfter,
  pathSegment,
  redact,
  textResult,
  truncatedResult,
  withRetry,
} from "../src/util.js";

test("results wrap data and errors", () => {
  assert.deepEqual(JSON.parse(textResult({ a: 1 }).content[0].text), { a: 1 });
  assert.equal(errorResult("boom").isError, true);
  assert.equal(errorResult("boom").content[0].text, "Error: boom");
  assert.ok(!truncatedResult({ a: 1 }).content[0].text.includes("TRUNCATED"));
  assert.match(truncatedResult({ a: "x".repeat(200) }, 50).content[0].text, /TRUNCATED/);
});

test("redact removes configured secrets, GitHub token shapes and bearer values", () => {
  const text = redact("Bearer abc.def and github_pat_11ABC_def and ghp_abcdefg and mysecretvalue", ["mysecretvalue", "ab"]);
  assert.ok(!text.includes("abc.def"));
  assert.ok(!text.includes("github_pat_11ABC_def"));
  assert.ok(!text.includes("ghp_abcdefg"));
  assert.ok(!text.includes("mysecretvalue"));
  assert.ok(text.includes(REDACTED));
  assert.equal(messageOf(new Error("tok ghs_zzzzzz"), []), `tok ${REDACTED}`);
  assert.equal(messageOf("plain"), "plain");
});

test("errorClass maps errors to classes without remote text", () => {
  assert.equal(errorClass(new Error("x")), "internal error");
  assert.equal(errorClass(new GithubApiError("m")), "network error");
  assert.equal(errorClass(new GithubApiError("m", { kind: "shape" })), "unexpected response");
  assert.equal(errorClass(new GithubApiError("m", { status: 401 })), "credential rejected");
  assert.equal(errorClass(new GithubApiError("m", { status: 403, rateLimited: true })), "rate limited");
  assert.equal(errorClass(new GithubApiError("m", { status: 429 })), "rate limited");
  assert.equal(errorClass(new GithubApiError("m", { status: 404 })), "not found");
  assert.equal(errorClass(new GithubApiError("m", { status: 403 })), "permission denied");
  assert.equal(errorClass(new GithubApiError("m", { status: 403 }), { permission: "actions" }), "permission denied (actions)");
  assert.equal(errorClass(new GithubApiError("m", { status: 502 })), "github error 502");
});

test("segment helpers refuse traversal", () => {
  assert.equal(isSegment("my-repo.v2"), true);
  assert.equal(isSegment(".."), false);
  assert.equal(isSegment("a b"), false);
  assert.equal(pathSegment("a/b"), "a%2Fb");
  assert.throws(() => pathSegment(".."), /Invalid path segment/);
  assert.throws(() => pathSegment(""), /Invalid path segment/);
});

test("parseRetryAfter handles seconds, dates and garbage", () => {
  assert.equal(parseRetryAfter("5"), 5000);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter(""), null);
  assert.equal(parseRetryAfter("soon"), null);
  assert.equal(parseRetryAfter("Wed, 18 Nov 2026 12:00:10 GMT", Date.parse("2026-11-18T12:00:00Z")), 10000);
  assert.equal(parseRetryAfter("Wed, 18 Nov 2026 11:00:00 GMT", Date.parse("2026-11-18T12:00:00Z")), 0);
});

test("withRetry retries rate limits and 5xx with backoff and gives up", async () => {
  const delays = [];
  const sleep = async (ms) => delays.push(ms);
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw new GithubApiError("x", { status: 502 });
      if (calls === 2) throw new GithubApiError("x", { status: 403, rateLimited: true, retryAfterMs: 7000 });
      return "ok";
    },
    { sleep }
  );
  assert.equal(result, "ok");
  assert.deepEqual(delays, [1000, 7000]);
  await assert.rejects(withRetry(async () => { throw new GithubApiError("x", { status: 429 }); }, { sleep, retries: 1 }), { status: 429 });
  await assert.rejects(withRetry(async () => { throw new GithubApiError("x", { status: 404 }); }, { sleep }), { status: 404 });
  await assert.rejects(
    withRetry(async () => { throw new GithubApiError("x", { status: 429, rateLimited: true, retryAfterMs: 3600000 }); }, { sleep }),
    { status: 429 }
  );
  assert.deepEqual(delays, [1000, 7000, 1000]);
  assert.equal(await withRetry(async () => "plain"), "plain");
});

test("default sleep resolves", async () => {
  let calls = 0;
  await withRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw new GithubApiError("x", { status: 500, retryAfterMs: 1 });
      return calls;
    }
  );
  assert.equal(calls, 2);
});

test("nextLink extracts the next relation", () => {
  assert.equal(nextLink('<https://api.github.com/a?page=2>; rel="next", <https://api.github.com/a?page=9>; rel="last"'), "https://api.github.com/a?page=2");
  assert.equal(nextLink('<https://api.github.com/a?page=1>; rel="prev"'), null);
  assert.equal(nextLink(null), null);
});

test("median handles odd, even and empty", () => {
  assert.equal(median([]), null);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test("normalizeDay and parseRange validate input", () => {
  assert.equal(normalizeDay("2026-11-18T10:00:00Z", "from"), "2026-11-18");
  assert.throws(() => normalizeDay("", "from"), /required/);
  assert.throws(() => normalizeDay(5, "from"), /required/);
  assert.throws(() => normalizeDay("2026-02-30", "to"), /Invalid to/);
  assert.deepEqual(parseRange("2026-10-01", "2026-11-18"), { from: "2026-10-01", to: "2026-11-18" });
  assert.throws(() => parseRange("2026-11-18", "2026-10-01"), /before from/);
  assert.throws(() => parseRange("2024-01-01", "2026-11-18"), /maximum/);
  assert.equal(addDays("2026-11-30", 1), "2026-12-01");
});

test("monthWindows clips edges and isPartialWindow flags open or cut months", () => {
  const windows = monthWindows("2026-10-15", "2026-12-10");
  assert.deepEqual(windows.map((window) => [window.key, window.from, window.to]), [
    ["2026-10", "2026-10-15", "2026-10-31"],
    ["2026-11", "2026-11-01", "2026-11-30"],
    ["2026-12", "2026-12-01", "2026-12-10"],
  ]);
  assert.equal(isPartialWindow(windows[0], "2026-12-20"), true);
  assert.equal(isPartialWindow(windows[1], "2026-12-20"), false);
  assert.equal(isPartialWindow(windows[1], "2026-11-18"), true);
  const wrap = monthWindows("2026-12-01", "2027-01-31");
  assert.deepEqual(wrap.map((window) => window.key), ["2026-12", "2027-01"]);
});

test("time zone helpers bucket by local midnight", () => {
  assert.equal(isValidTimeZone("America/Sao_Paulo"), true);
  assert.equal(isValidTimeZone("Nope/Nowhere"), false);
  const zone = "America/Sao_Paulo";
  assert.equal(dayOf(Date.parse("2026-11-01T02:30:00Z"), zone), "2026-10-31");
  assert.equal(monthOf(Date.parse("2026-11-01T02:30:00Z"), zone), "2026-10");
  assert.equal(new Date(dayStartMs("2026-11-01", zone)).toISOString(), "2026-11-01T03:00:00.000Z");
  assert.equal(new Date(dayEndMs("2026-11-30", zone)).toISOString(), "2026-12-01T02:59:59.000Z");
  assert.equal(isoSeconds(Date.parse("2026-11-01T03:00:00.000Z")), "2026-11-01T03:00:00Z");
  assert.equal(dayOf(Date.parse("2026-11-18T12:00:00Z"), "UTC"), "2026-11-18");
});
