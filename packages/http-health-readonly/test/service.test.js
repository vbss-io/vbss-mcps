import assert from "node:assert/strict";
import test from "node:test";
import { createService, STALE_AFTER_MS } from "../src/service.js";
import { makeClock, makeStack, makeTarget, okProbe, tempBase } from "./helpers.js";

const TARGETS = [makeTarget(), makeTarget({ name: "web", url: "https://web.example.test/?k=secret", project: "proj-b" })];

test("listTargets exposes name, url without query, project and expectations", () => {
  const temp = tempBase("svc-list");
  try {
    const stack = makeStack({ dir: temp.dir, targets: [makeTarget({ expectStatus: 204, bodyRegexSource: "ok" }), TARGETS[1]], probe: okProbe() });
    const targets = stack.service.listTargets();
    assert.deepEqual(targets[0], { name: "api", url: "https://api.example.test/status", project: "proj-a", expectStatus: 204, expectBodyRegex: "ok" });
    assert.equal(targets[1].url, "https://web.example.test/");
    assert.ok(!JSON.stringify(targets).includes("secret"));
  } finally {
    temp.cleanup();
  }
});

test("checkNow records one result per target and a single named target", async () => {
  const temp = tempBase("svc-check");
  try {
    const probe = okProbe();
    const stack = makeStack({ dir: temp.dir, targets: TARGETS, probe });
    const all = await stack.service.checkNow();
    assert.deepEqual(all.map((item) => item.check.target), ["api", "web"]);
    assert.ok(all.every((item) => item.recorded && item.check.at === "2026-11-18T12:00:00.000Z"));
    const one = await stack.service.checkNow("web");
    assert.equal(one.length, 1);
    assert.equal(probe.calls.length, 3);
    const stored = await stack.history.readRange("web", Date.parse("2026-11-18T00:00:00Z"), Date.parse("2026-11-19T00:00:00Z"));
    assert.equal(stored.length, 2);
    await assert.rejects(stack.service.checkNow("nope"), /Target "nope" is not configured\. Configured: api, web/);
  } finally {
    temp.cleanup();
  }
});

test("a storage failure still returns the result flagged as not recorded", async () => {
  const history = {
    record: async () => {
      throw new Error("disk full");
    },
  };
  const service = createService({ config: { targets: [makeTarget()], timeoutMs: 1000, timezone: "UTC" }, probe: okProbe(), history, now: () => new Date("2026-11-18T12:00:00Z") });
  const [result] = await service.checkNow();
  assert.equal(result.recorded, false);
  assert.equal(result.check.ok, true);
});

test("ensureFresh reuses a check younger than 10 minutes and refreshes an older or missing one", async () => {
  const temp = tempBase("svc-fresh");
  try {
    const probe = okProbe();
    const clock = makeClock();
    const stack = makeStack({ dir: temp.dir, probe, clock });
    const target = TARGETS[0];
    const first = await stack.service.ensureFresh(target);
    assert.equal(first.refreshed, true);
    clock.advance(STALE_AFTER_MS - 1);
    const second = await stack.service.ensureFresh(target);
    assert.equal(second.refreshed, false);
    assert.equal(second.check.at, "2026-11-18T12:00:00.000Z");
    clock.advance(1);
    const third = await stack.service.ensureFresh(target);
    assert.equal(third.refreshed, true);
    assert.equal(probe.calls.length, 2);
  } finally {
    temp.cleanup();
  }
});

test("dailyRollups buckets by local day, marks today partial and leaves empty days null", async () => {
  const temp = tempBase("svc-daily");
  try {
    const clock = makeClock(Date.parse("2026-11-18T15:00:00Z"));
    const stack = makeStack({ dir: temp.dir, probe: okProbe(), clock, timezone: "America/Sao_Paulo" });
    const put = (at, extra = {}) =>
      stack.history.record({ target: "api", project: "proj-a", at, status: 200, latencyMs: 50, ok: true, errorClass: null, tlsDaysToExpiry: 30, ...extra });
    await put("2026-11-16T02:59:00.000Z");
    await put("2026-11-16T03:00:00.000Z");
    await put("2026-11-18T10:00:00.000Z", { ok: false, latencyMs: null, tlsDaysToExpiry: null });
    const days = await stack.service.dailyRollups(stack.config.targets[0], "2026-11-15", "2026-11-19");
    assert.deepEqual(days.map((day) => day.day), ["2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19"]);
    assert.equal(days[0].rollup.checks, 1);
    assert.equal(days[1].rollup.checks, 1);
    assert.equal(days[2].rollup, null);
    assert.equal(days[3].rollup.failures, 1);
    assert.equal(days[3].partial, true);
    assert.equal(days[1].partial, false);
    assert.equal(days[4].rollup, null);
    assert.equal(days[1].from, "2026-11-16T03:00:00.000Z");
    assert.equal(days[1].to, "2026-11-17T03:00:00.000Z");
  } finally {
    temp.cleanup();
  }
});

test("historyOf returns the rollup, the newest raw checks up to the limit and rejects unknown targets", async () => {
  const temp = tempBase("svc-history");
  try {
    const clock = makeClock();
    const stack = makeStack({ dir: temp.dir, probe: okProbe(), clock });
    for (let index = 0; index < 4; index++) {
      await stack.service.checkNow("api");
      clock.advance(60000);
    }
    const result = await stack.service.historyOf("api", { from: "2026-11-17", to: "2026-11-18" }, 2);
    assert.equal(result.totalChecks, 4);
    assert.equal(result.returnedChecks, 2);
    assert.equal(result.checks.length, 2);
    assert.equal(result.checks[1].at, "2026-11-18T12:03:00.000Z");
    assert.deepEqual(result.days[0], { day: "2026-11-17", partial: false, checks: null });
    assert.equal(result.days[1].checks, 4);
    assert.equal(result.days[1].partial, true);
    assert.ok(!("url" in result.checks[0]));
    await assert.rejects(stack.service.historyOf("zzz", { from: "2026-11-17", to: "2026-11-18" }, 5), /not configured/);
  } finally {
    temp.cleanup();
  }
});
