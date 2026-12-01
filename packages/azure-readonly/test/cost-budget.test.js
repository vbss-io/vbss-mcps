import { test } from "node:test";
import assert from "node:assert/strict";
import { createBudget, createGate, createPacing, isFinalRange, monthsSpanned, QPU_LIMIT, WINDOW_MS } from "../src/cost-gate.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { badRequest, cliOrg, costResult, fakeClock, fakeRest, fastSettings, httpError, makeManager, SUB_A, SUB_B } from "./helpers.js";

const NOW = new Date("2026-11-18T12:00:00Z");
const TAGGED = { costTag: "project", costTagExplicit: false, keyVaultExclude: null };

function qpuOf(definition) {
  const from = new Date(definition.timePeriod.from);
  const to = new Date(definition.timePeriod.to);
  return monthsSpanned(from, to);
}

function pacingFixture() {
  const clock = fakeClock();
  const pacing = createPacing({ now: clock.now, sleep: clock.sleep });
  return { clock, pacing, budget: createBudget(pacing), gateFor: (key, budget) => createGate(pacing, key, budget ?? createBudget(pacing)) };
}

test("monthsSpanned counts the calendar months a query touches", () => {
  const d = (text) => new Date(`${text}T00:00:00Z`);
  assert.equal(monthsSpanned(d("2026-11-01"), d("2026-11-30")), 1);
  assert.equal(monthsSpanned(d("2026-08-01"), d("2026-11-18")), 4);
  assert.equal(monthsSpanned(d("2025-12-15"), d("2026-02-01")), 3);
  assert.equal(monthsSpanned(d("2026-11-05"), d("2026-11-01")), 1);
});

test("isFinalRange treats data older than the 3 day lag as final", () => {
  assert.equal(isFinalRange("2026-11-15", "2026-11-18"), true);
  assert.equal(isFinalRange("2026-11-16", "2026-11-18"), false);
});

test("the gate admits at most 12 QPU per 10 s window per tenant, sequentially", async () => {
  const { clock, gateFor } = pacingFixture();
  const gate = gateFor("tenant-a");
  const stamps = [];
  for (let i = 0; i < 5; i++) {
    await gate.run(5, async () => stamps.push({ at: clock.at, qpu: 5 }));
  }
  assert.deepEqual(stamps.map((entry) => entry.at), [0, 0, 10000, 10000, 20000]);
  for (const entry of stamps) {
    const inWindow = stamps.filter((other) => other.at > entry.at - WINDOW_MS && other.at <= entry.at);
    assert.ok(inWindow.reduce((sum, other) => sum + other.qpu, 0) <= QPU_LIMIT);
  }
  assert.equal(gate.spent, 25);
});

test("tenants have independent buckets and share the process-level state across gates", async () => {
  const { clock, pacing, gateFor } = pacingFixture();
  await gateFor("a").run(12, async () => null);
  await gateFor("b").run(12, async () => null);
  assert.deepEqual(clock.slept, []);
  const again = createGate(pacing, "a", createBudget(pacing));
  await again.run(1, async () => null);
  assert.deepEqual(clock.slept, [WINDOW_MS]);
});

test("a query bigger than the whole window is admitted alone", async () => {
  const { clock, gateFor } = pacingFixture();
  const gate = gateFor("t");
  await gate.run(30, async () => null);
  await gate.run(1, async () => null);
  assert.deepEqual(clock.slept, [WINDOW_MS]);
});

test("the gate retries 429 and 5xx honoring Retry-After, and rethrows the rest", async () => {
  const { clock, gateFor } = pacingFixture();
  const gate = gateFor("t");
  let attempts = 0;
  const result = await gate.run(1, async () => {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error("Too many requests"), { statusCode: 429, retryAfterMs: 2500 });
    if (attempts === 2) throw httpError(503);
    return "ok";
  });
  assert.equal(result, "ok");
  assert.deepEqual(clock.slept, [2500, 10000]);
  await assert.rejects(() => gate.run(1, async () => { throw badRequest("nope"); }), { statusCode: 400 });
  let calls = 0;
  await assert.rejects(() => gate.run(1, async () => { calls += 1; throw httpError(500); }), { statusCode: 500 });
  assert.equal(calls, 3);
});

test("the gate reads Retry-After from SDK error responses and ignores invalid values", async () => {
  const { clock, gateFor } = pacingFixture();
  const gate = gateFor("t");
  let attempts = 0;
  await gate.run(1, async () => {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error("x"), { statusCode: 429, response: { headers: { get: () => "7" } } });
    if (attempts === 2) throw Object.assign(new Error("x"), { statusCode: 429, response: { headers: { get: () => "abc" } } });
    return "ok";
  });
  assert.deepEqual(clock.slept, [7000, 10000]);
});

test("the per-snapshot budget turns excess sleeping into a throttled class", async () => {
  const { clock, pacing } = pacingFixture();
  const budget = createBudget(pacing, 20000);
  const gate = createGate(pacing, "t", budget);
  await assert.rejects(
    () => gate.run(1, async () => { throw Object.assign(new Error("x"), { statusCode: 429, retryAfterMs: 12000 }); }),
    { message: "throttled", statusCode: 429 }
  );
  assert.deepEqual(clock.slept, [12000]);
  assert.equal(budget.slept, 12000);
});

function usageRecorder(clock, calls) {
  return async (_org, scope, definition) => {
    const qpu = qpuOf(definition);
    calls.push({ scope, at: clock.at, qpu, granularity: definition.dataset.granularity, tag: definition.dataset.grouping?.[0]?.type === "TagKey" });
    const grouping = definition.dataset.grouping?.[0];
    if (grouping?.type === "TagKey") {
      return costResult(["PreTaxCost", "TagValue", "BillingMonth", "Currency"], [[1, "menu", "2026-10-01T00:00:00", "BRL"]]);
    }
    if (definition.dataset.granularity === "Daily") {
      return costResult(["PreTaxCost", "UsageDate", "Currency"], [[2, 20261101, "BRL"], [4, 20261102, "BRL"]]);
    }
    if (definition.dataset.granularity === "Monthly" && !grouping) {
      return costResult(["PreTaxCost", "BillingMonth", "Currency"], [[100, "2026-08-01T00:00:00", "BRL"]]);
    }
    return costResult(
      ["PreTaxCost", "ServiceName", "BillingMonth", "Currency"],
      ["2026-09", "2026-10", "2026-11"].map((month) => [10, "Storage", `${month}-01T00:00:00`, "BRL"])
    );
  };
}

function ownerConfig() {
  const credit = { start: "2026-08-01", end: "2026-11-29", initial: 1000, currency: "BRL" };
  return [
    cliOrg("vbss", [SUB_A], { tenantId: "tenant-1", credit }),
    cliOrg("sponsor", [SUB_B], { tenantId: "tenant-1" }),
  ];
}

test("QPU budget of a sample setup: 2 orgs, credit set, 3 month period", async () => {
  const clock = fakeClock();
  const settings = fastSettings(TAGGED, clock);
  const calls = [];
  const restCalls = [];
  const rest = fakeRest(async (method, url) => {
    restCalls.push({ at: clock.at, qpu: 1, url });
    return method === "PAGED" ? { items: [], truncated: false } : { status: 204, body: null };
  });
  const { manager } = makeManager(ownerConfig(), { usage: usageRecorder(clock, calls), clients: () => ({ rest }) });
  const first = await collectSourceSnapshot(manager, { from: "2026-09-01", to: "2026-11-30" }, NOW, settings);
  const firstQuery = calls.reduce((sum, call) => sum + call.qpu, 0);
  const firstRest = restCalls.length;
  assert.equal(firstQuery + firstRest, 19);
  const perOrg = (scope) => calls.filter((call) => call.scope.endsWith(scope)).reduce((sum, call) => sum + call.qpu, 0);
  assert.equal(perOrg(SUB_A), 3 + 3 + 1 + 1);
  assert.equal(perOrg(SUB_B), 3 + 3 + 1);
  assert.equal(firstRest, 4);
  const timeline = [...calls, ...restCalls].sort((a, b) => a.at - b.at);
  for (const entry of timeline) {
    const window = timeline.filter((other) => other.at > entry.at - WINDOW_MS && other.at <= entry.at);
    assert.ok(window.reduce((sum, other) => sum + other.qpu, 0) <= QPU_LIMIT);
  }
  assert.ok(clock.slept.length > 0);
  assert.ok(clock.slept.reduce((sum, ms) => sum + ms, 0) <= 90000);
  assert.ok(first.series.some((series) => series.metric === "cost_by_tag"));
  assert.ok(first.series.some((series) => series.metric === "credit_consumed_estimate"));

  const callsBefore = calls.length;
  const restBefore = restCalls.length;
  await collectSourceSnapshot(manager, { from: "2026-09-01", to: "2026-11-30" }, NOW, settings);
  const secondQuery = calls.slice(callsBefore).reduce((sum, call) => sum + call.qpu, 0);
  assert.equal(secondQuery + (restCalls.length - restBefore), 16);
  assert.equal(calls.slice(callsBefore).some((call) => call.granularity === "Monthly" && !call.tag && call.qpu === 4), false);
});

test("credit consumption reuses cached closed months and the main query result", async () => {
  const clock = fakeClock();
  const settings = fastSettings({ costTag: null, costTagExplicit: false, keyVaultExclude: null }, clock);
  const calls = [];
  const { manager } = makeManager([ownerConfig()[0]], { usage: usageRecorder(clock, calls) });
  await collectSourceSnapshot(manager, { from: "2026-09-01", to: "2026-11-30" }, NOW, settings);
  const credit = calls.filter((call) => call.granularity === "Monthly" && call.qpu === 1 && !call.tag);
  assert.equal(credit.length, 1);
  const before = calls.length;
  await collectSourceSnapshot(manager, { from: "2026-09-01", to: "2026-11-30" }, NOW, settings);
  const second = calls.slice(before).filter((call) => call.granularity === "Monthly");
  assert.equal(second.length, 1);
  assert.equal(second[0].qpu, 3);
});

test("cost by tag is skipped when it would exceed the budget unless explicitly configured", async () => {
  const wide = { from: "2025-12-01", to: "2026-11-30" };
  const implicit = [];
  const first = makeManager([cliOrg("acme", [SUB_A])], { usage: usageRecorder(fakeClock(), implicit) });
  const result = await collectSourceSnapshot(first.manager, wide, NOW, fastSettings(TAGGED));
  assert.equal(implicit.some((call) => call.tag), false);
  assert.ok(result.notes.some((note) => note.includes("cost by tag skipped") && note.includes("AZURE_COST_TAG")));
  const explicit = [];
  const second = makeManager([cliOrg("acme", [SUB_A])], { usage: usageRecorder(fakeClock(), explicit) });
  await collectSourceSnapshot(second.manager, wide, NOW, fastSettings({ ...TAGGED, costTagExplicit: true }));
  assert.equal(explicit.some((call) => call.tag), true);
});

test("the rich column fallback decision is remembered per subscription for the process", async () => {
  const settings = fastSettings({ costTag: null, costTagExplicit: false, keyVaultExclude: null });
  const seen = [];
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async (_org, _scope, definition) => {
      const rich = "CostUSD" in definition.dataset.aggregation;
      seen.push(rich);
      if (rich) throw badRequest("Invalid column CostUSD");
      return costResult(["PreTaxCost", "ServiceName", "BillingMonth"], [[1, "Storage", "2026-10-01T00:00:00"]]);
    },
  });
  const first = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, settings);
  const afterFirst = seen.filter(Boolean).length;
  assert.equal(afterFirst, 1);
  const second = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, settings);
  assert.equal(seen.filter(Boolean).length, 1);
  assert.ok(first.notes.some((note) => note.includes("used PreTaxCost only")));
  assert.ok(second.notes.some((note) => note.includes("used PreTaxCost only")));
});

test("a rich column success is remembered too, so a later failure is not retried with the base columns silently", async () => {
  const settings = fastSettings({ costTag: null, costTagExplicit: false, keyVaultExclude: null });
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost", "ServiceName", "BillingMonth"], [[1, "Storage", "2026-10-01T00:00:00"]]),
  });
  await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, settings);
  assert.equal(settings.pacing.richSupport.get(`subscriptions/${SUB_A}`), true);
});

test("a forecast with no data is remembered and costs no QPU on the next snapshot", async () => {
  const settings = fastSettings({ costTag: null, costTagExplicit: false, keyVaultExclude: null });
  const rest = fakeRest(async () => ({ status: 204, body: null }));
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost", "UsageDate"], [[2, 20261101]]),
    clients: () => ({ rest }),
  });
  await collectSourceSnapshot(manager, { from: "2026-11-01", to: "2026-11-30" }, NOW, settings);
  const second = await collectSourceSnapshot(manager, { from: "2026-11-01", to: "2026-11-30" }, NOW, settings);
  assert.equal(rest.calls.filter((call) => call.method === "POST").length, 1);
  assert.ok(second.notes.some((note) => note.includes("(remembered), used run-rate")));
});

test("throttling beyond the 90 s sleep budget leaves the series unknown with a note", async () => {
  const clock = fakeClock();
  const settings = fastSettings({ costTag: null, costTagExplicit: false, keyVaultExclude: null }, clock);
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => {
      throw Object.assign(new Error("Too many requests"), { statusCode: 429, retryAfterMs: 50000 });
    },
  });
  const result = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, NOW, settings);
  const cost = result.series.find((series) => series.metric === "cost");
  assert.equal(cost.points[0].value, null);
  assert.equal(cost.points[0].completeness, "unknown");
  assert.ok(result.notes.some((note) => note.includes("cost query failed") && note.endsWith("throttled")));
  assert.ok(clock.slept.reduce((sum, ms) => sum + ms, 0) <= 90000);
});

test("REST cost calls are paced by the same budget and never retried inside the client", async () => {
  const clock = fakeClock();
  const settings = fastSettings({ costTag: null, costTagExplicit: false, keyVaultExclude: null }, clock);
  const rest = fakeRest(async () => {
    throw Object.assign(new Error("x"), { statusCode: 429, retryAfterMs: 1000 });
  });
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost", "UsageDate"], [[2, 20261101]]),
    clients: () => ({ rest }),
  });
  const result = await collectSourceSnapshot(manager, { from: "2026-11-01", to: "2026-11-30" }, NOW, settings);
  assert.equal(rest.calls.filter((call) => call.method === "POST").length, 3);
  assert.deepEqual(rest.calls[0].rest[1].maxRetries, 0);
  assert.equal(typeof rest.calls[0].rest[1].sleep, "function");
  assert.ok(result.notes.some((note) => note.includes("cost forecast unavailable: throttled")));
});

test("health paces its cost probes through the same tenant bucket", async () => {
  const clock = fakeClock();
  const settings = fastSettings({ costTag: null, costTagExplicit: false, keyVaultExclude: null }, clock);
  const rest = fakeRest(async () => ({ status: 200, body: { value: [] } }));
  const { manager } = makeManager(ownerConfig(), {
    usage: async () => costResult(["PreTaxCost"], []),
    clients: () => ({ rest }),
  });
  const health = await collectSourceHealth(manager, NOW, settings);
  assert.equal(health.ok, true);
  assert.deepEqual(clock.slept, []);
});
