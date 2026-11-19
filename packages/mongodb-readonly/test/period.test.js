import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveTimezone,
  todayIn,
  parseDay,
  addDays,
  startOfDay,
  parseRange,
  buildWindows,
  isPartial,
} from "../src/period.js";

test("resolveTimezone defaults to UTC and validates IANA names", () => {
  assert.equal(resolveTimezone(undefined), "UTC");
  assert.equal(resolveTimezone("  "), "UTC");
  assert.equal(resolveTimezone(" America/Sao_Paulo "), "America/Sao_Paulo");
  assert.throws(() => resolveTimezone("Mars/Base"), /MONGO_TIMEZONE "Mars\/Base" is not a valid IANA time zone/);
});

test("todayIn uses the calendar date of the zone", () => {
  const instant = new Date("2026-11-19T01:00:00Z");
  assert.equal(todayIn(instant, "UTC"), "2026-11-19");
  assert.equal(todayIn(instant, "America/Sao_Paulo"), "2026-11-18");
});

test("parseDay accepts ISO dates and timestamps and rejects the rest", () => {
  assert.equal(parseDay("2026-11-18", "from"), "2026-11-18");
  assert.equal(parseDay("2026-11-18T10:00:00Z", "from"), "2026-11-18");
  assert.throws(() => parseDay("18/11/2026", "from"), /from must be an ISO date/);
  assert.throws(() => parseDay(undefined, "to"), /to must be an ISO date/);
  assert.throws(() => parseDay("2026-02-30", "to"), /to is not a valid calendar date/);
});

test("addDays crosses month and year boundaries", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
});

test("startOfDay returns the instant the local day begins", () => {
  assert.equal(startOfDay("2026-11-01", "UTC").toISOString(), "2026-11-01T00:00:00.000Z");
  assert.equal(startOfDay("2026-11-01", "America/Sao_Paulo").toISOString(), "2026-11-01T03:00:00.000Z");
  assert.equal(startOfDay("2026-03-08", "America/New_York").toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(startOfDay("2026-03-09", "America/New_York").toISOString(), "2026-03-09T04:00:00.000Z");
  assert.equal(startOfDay("2026-01-01", "Asia/Kolkata").toISOString(), "2025-12-31T18:30:00.000Z");
});

test("startOfDay returns the first instant of the local date when midnight does not exist or repeats", () => {
  assert.equal(startOfDay("2026-09-06", "America/Santiago").toISOString(), "2026-09-06T04:00:00.000Z");
  assert.equal(startOfDay("2026-09-05", "America/Santiago").toISOString(), "2026-09-05T04:00:00.000Z");
  assert.equal(startOfDay("2026-09-07", "America/Santiago").toISOString(), "2026-09-07T03:00:00.000Z");
  assert.equal(startOfDay("2026-04-05", "America/Santiago").toISOString(), "2026-04-05T04:00:00.000Z");
  assert.equal(startOfDay("2026-04-04", "America/Santiago").toISOString(), "2026-04-04T03:00:00.000Z");
  assert.equal(startOfDay("2026-11-01", "America/Havana").toISOString(), "2026-11-01T04:00:00.000Z");
  assert.equal(startOfDay("2026-03-08", "America/Havana").toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(startOfDay("2026-03-09", "America/Havana").toISOString(), "2026-03-09T04:00:00.000Z");
});

test("startOfDay falls back to the next existing instant when the whole local date was skipped", () => {
  assert.equal(startOfDay("2011-12-30", "Pacific/Apia").toISOString(), "2011-12-30T10:00:00.000Z");
});

test("parseRange validates order", () => {
  assert.deepEqual(parseRange("2026-10-01", "2026-10-31"), { fromDay: "2026-10-01", toDay: "2026-10-31" });
  assert.throws(() => parseRange("2026-10-31", "2026-10-01"), /must not be before from/);
});

test("buildWindows by month clips the first and last month to the range", () => {
  const windows = buildWindows("2026-10-15", "2027-01-10", "month");
  assert.deepEqual(
    windows.map((window) => [window.key, window.from, window.to, window.calendarEnd]),
    [
      ["2026-10", "2026-10-15", "2026-10-31", "2026-10-31"],
      ["2026-11", "2026-11-01", "2026-11-30", "2026-11-30"],
      ["2026-12", "2026-12-01", "2026-12-31", "2026-12-31"],
      ["2027-01", "2027-01-01", "2027-01-10", "2027-01-31"],
    ]
  );
});

test("buildWindows by day yields one window per day", () => {
  const windows = buildWindows("2026-02-27", "2026-03-01", "day");
  assert.deepEqual(windows.map((window) => window.key), ["2026-02-27", "2026-02-28", "2026-03-01"]);
  assert.deepEqual(windows[0], { key: "2026-02-27", from: "2026-02-27", to: "2026-02-27", calendarEnd: "2026-02-27" });
});

test("isPartial flags the current month and the last three days", () => {
  const today = "2026-11-18";
  assert.equal(isPartial({ calendarEnd: "2026-11-30", to: "2026-11-18" }, today), true);
  assert.equal(isPartial({ calendarEnd: "2026-10-31", to: "2026-10-31" }, today), false);
  assert.equal(isPartial({ calendarEnd: "2026-11-15", to: "2026-11-15" }, today), true);
  assert.equal(isPartial({ calendarEnd: "2026-11-14", to: "2026-11-14" }, today), false);
});
