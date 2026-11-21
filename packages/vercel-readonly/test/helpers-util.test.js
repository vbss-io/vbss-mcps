import { test } from "node:test";
import assert from "node:assert/strict";
import { VercelApiError } from "../src/client.js";
import {
  addDays,
  addMonths,
  average,
  chunkRange,
  daysInRange,
  errorClass,
  isGateError,
  maxDay,
  minDay,
  percentile,
  round,
  sanitizeLabel,
} from "../src/util.js";

test("date helpers add days and months in UTC and clamp to the month length", () => {
  assert.equal(addDays("2026-11-18", 1), "2026-11-19");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(addMonths("2026-11-18", -1), "2026-10-18");
  assert.equal(addMonths("2026-03-31", -1), "2026-02-28");
  assert.equal(addMonths("2026-01-15", -12), "2025-01-15");
  assert.equal(addMonths("2026-11-18", 3), "2027-02-18");
  assert.equal(maxDay("2026-01-01", "2026-02-01"), "2026-02-01");
  assert.equal(maxDay("2026-03-01", "2026-02-01"), "2026-03-01");
  assert.equal(minDay("2026-01-01", "2026-02-01"), "2026-01-01");
  assert.equal(minDay("2026-03-01", "2026-02-01"), "2026-02-01");
  assert.deepEqual(daysInRange("2026-02-27", "2026-03-02"), ["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
  assert.deepEqual(chunkRange("2026-01-01", "2026-01-07", 3), [
    { from: "2026-01-01", to: "2026-01-03" },
    { from: "2026-01-04", to: "2026-01-06" },
    { from: "2026-01-07", to: "2026-01-07" },
  ]);
});

test("statistics helpers use nearest rank percentiles and tolerate empty input", () => {
  assert.equal(percentile([], 0.95), null);
  assert.equal(percentile([5], 0.95), 5);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
  assert.equal(percentile([10, 1, 5, 3], 0.5), 3);
  assert.equal(average([]), null);
  assert.equal(average([1, 2, 6]), 3);
  assert.equal(round(1.23456, 2), 1.23);
  assert.equal(round(2.5), 2.5);
});

test("sanitizeLabel keeps a safe subset and refuses empty or non-string values", () => {
  assert.equal(sanitizeLabel("Fast Data Transfer"), "Fast_Data_Transfer");
  assert.equal(sanitizeLabel("  a/b?c  "), "a_b_c");
  assert.equal(sanitizeLabel("x".repeat(100)).length, 64);
  assert.equal(sanitizeLabel("***"), null);
  assert.equal(sanitizeLabel(42), null);
  assert.equal(sanitizeLabel(null), null);
});

test("errorClass names the failure class and resource without any API text or ids", () => {
  const api = (status, message = "free text with prj_secret123") => new VercelApiError(message, { status });
  assert.equal(errorClass(api(404), "billing"), "not found (billing)");
  assert.equal(errorClass(api(401), "billing"), "unauthorized (billing)");
  assert.equal(errorClass(api(400), "billing"), "bad request (billing)");
  assert.equal(errorClass(api(422), "billing"), "bad request (billing)");
  assert.equal(errorClass(api(403), "billing"), "permission denied (billing)");
  assert.equal(errorClass(api(402), "observability"), "plan required (observability)");
  assert.equal(errorClass(api(429), "domains"), "rate limited (domains)");
  assert.equal(errorClass(api(200), "domains"), "unrecognized response (domains)");
  assert.equal(errorClass(api(503), "domains"), "vercel error 503 (domains)");
  assert.equal(errorClass(new VercelApiError("boom"), "domains"), "network error (domains)");
  assert.equal(errorClass(new Error("x"), "domains"), "domains error");
  assert.ok(!errorClass(api(500), "domains").includes("prj_secret123"));
  assert.equal(isGateError(api(402)), true);
  assert.equal(isGateError(api(500)), false);
  assert.equal(isGateError(undefined), false);
});
