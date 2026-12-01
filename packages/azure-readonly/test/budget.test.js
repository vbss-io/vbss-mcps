import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { ClientManager, createClients } from "../src/client-manager.js";
import { createPacing } from "../src/cost-gate.js";
import { featureKeys } from "../src/features.js";
import * as source from "../src/source.js";
import { createFakeAzure, extraOrgs, fastPacing, NOW, ownerOrgs } from "./fake-azure.js";
import { runScenarios } from "./scenarios.js";

const PERIOD = { from: "2026-08-01", to: "2026-11-18" };
const BUDGET_NOTE = /^[a-z0-9]+: time budget exhausted \(\d+ not collected\)$/;
const GOLDEN = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./fixtures/main-golden.json", import.meta.url)), "utf8"));

function isGraph(url, method) {
  return method === "POST" && url.pathname.toLowerCase().endsWith("/providers/microsoft.resourcegraph/resources");
}

function noZeroWithoutValue(series) {
  for (const entry of series) {
    for (const point of entry.points) {
      assert.equal(point.value === null, point.completeness === "unknown", `${entry.metric} ${JSON.stringify(point)}`);
    }
  }
}

test("differential: snapshot and health equal the output recorded from main for the same fake HTTP inputs", async () => {
  const output = await runScenarios(source, { ClientManager, createClients }, createPacing);
  assert.deepEqual(JSON.parse(JSON.stringify(output)), GOLDEN);
});

test("concurrency: in-flight Azure requests never exceed the limit and do overlap", async () => {
  const fake = createFakeAzure({ latencyMs: 15 });
  const manager = fake.manager(extraOrgs(8));
  const result = await source.collectSourceSnapshot(manager, PERIOD, NOW, fastPacing(), { concurrency: 3 });
  assert.ok(fake.state.calls.length > 20);
  assert.ok(fake.state.peak <= 3, `peak ${fake.state.peak}`);
  assert.ok(fake.state.peak >= 2, `peak ${fake.state.peak}`);
  assert.equal(fake.state.inFlight, 0);
  assert.equal(result.notes.some((note) => /time budget/.test(note)), false);
});

test("concurrency: the default limit is 4 for health and snapshot", async () => {
  const fake = createFakeAzure({ latencyMs: 10 });
  const manager = fake.manager(extraOrgs(8));
  await source.collectSourceHealth(manager, NOW, fastPacing());
  assert.ok(fake.state.peak <= 4 && fake.state.peak >= 2, `peak ${fake.state.peak}`);
  fake.state.peak = 0;
  await source.collectSourceSnapshot(manager, PERIOD, NOW, fastPacing());
  assert.ok(fake.state.peak <= 4 && fake.state.peak >= 2, `peak ${fake.state.peak}`);
});

test("a 429 with a long Retry-After respects the deadline: no sleep, unknown values, class-only note", async () => {
  const sleeps = [];
  const settings = fastPacing();
  const sleep = settings.pacing.sleep;
  settings.pacing.sleep = async (ms) => {
    sleeps.push(ms);
    return sleep(ms);
  };
  const fake = createFakeAzure({
    override: ({ method, url }) =>
      method === "POST" && url.pathname.toLowerCase().endsWith("/providers/microsoft.costmanagement/query")
        ? { status: 429, headers: { "retry-after": "50" }, body: { error: { code: "TooManyRequests", message: "bob@example.com leaked" } } }
        : undefined,
  });
  const started = Date.now();
  const result = await source.collectSourceSnapshot(fake.manager(ownerOrgs()), PERIOD, NOW, settings, { budgetMs: 600 });
  assert.ok(Date.now() - started < 3000);
  assert.deepEqual(sleeps, []);
  const costs = result.series.filter((entry) => entry.metric === "cost");
  assert.equal(costs.length, 2);
  for (const entry of costs) assert.ok(entry.points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.ok(result.notes.some((note) => /cost query failed .*: throttled$/.test(note)));
  assert.doesNotMatch(JSON.stringify(result), /bob@example|leaked/);
  noZeroWithoutValue(result.series);
});

test("a short Retry-After inside the budget is still honored", async () => {
  let rejected = 0;
  const settings = fastPacing();
  const slept = [];
  const sleep = settings.pacing.sleep;
  settings.pacing.sleep = async (ms) => {
    slept.push(ms);
    return sleep(ms);
  };
  const fake = createFakeAzure({
    override: ({ method, url }) => {
      if (method === "POST" && url.pathname.toLowerCase().endsWith("/providers/microsoft.costmanagement/query") && rejected < 1) {
        rejected += 1;
        return { status: 429, headers: { "retry-after": "2" }, body: { error: { code: "TooManyRequests" } } };
      }
      return undefined;
    },
  });
  const result = await source.collectSourceSnapshot(fake.manager(ownerOrgs().slice(0, 1)), PERIOD, NOW, settings, { budgetMs: 30000 });
  assert.ok(slept.includes(2000));
  assert.ok(result.series.some((entry) => entry.metric === "cost" && entry.points.some((point) => point.value !== null)));
});

test("a hung request is aborted at the deadline, finished work is kept and the rest is unknown", async () => {
  const fake = createFakeAzure({ override: ({ method, url, signal, hang }) => (isGraph(url, method) ? hang(signal) : undefined) });
  const started = Date.now();
  const result = await source.collectSourceSnapshot(fake.manager(ownerOrgs()), PERIOD, NOW, fastPacing(), { budgetMs: 400 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 350 && elapsed < 3000, `elapsed ${elapsed}`);
  assert.ok(fake.state.aborted > 0);
  assert.equal(fake.state.inFlight, 0);
  const metrics = new Set(result.series.map((entry) => entry.metric));
  for (const kept of ["cost", "cost_by_tag", "cost_forecast_month_end", "credit_consumed_estimate", "secrets_expiring_30d"]) {
    assert.ok(metrics.has(kept), kept);
  }
  const cost = result.series.filter((entry) => entry.metric === "cost");
  assert.ok(cost.some((entry) => entry.points.some((point) => point.value !== null)));
  const advisor = result.series.filter((entry) => entry.metric === "advisor_recommendations");
  assert.ok(advisor.length > 0);
  for (const entry of advisor) assert.ok(entry.points.every((point) => point.value === null && point.completeness === "unknown"));
  const budgetNotes = result.notes.filter((note) => /time budget exhausted/.test(note));
  assert.equal(budgetNotes.length, 2);
  for (const note of budgetNotes) assert.match(note, BUDGET_NOTE);
  assert.deepEqual(budgetNotes.map((note) => note.split(":")[0]).sort(), ["sponsor", "vbss"]);
  assert.equal(result.notes.some((note) => /aborted|AbortError/.test(note)), false);
  noZeroWithoutValue(result.series);
});

test("a request hung on the first call leaves every cost value unknown and still returns on time", async () => {
  const fake = createFakeAzure({ override: ({ signal, hang }) => hang(signal) });
  const started = Date.now();
  const result = await source.collectSourceSnapshot(fake.manager(ownerOrgs()), PERIOD, NOW, fastPacing(), { budgetMs: 250 });
  assert.ok(Date.now() - started < 3000);
  assert.equal(fake.state.inFlight, 0);
  const cost = result.series.filter((entry) => entry.metric === "cost");
  assert.equal(cost.length, 2);
  for (const entry of cost) assert.ok(entry.points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.equal(result.notes.filter((note) => BUDGET_NOTE.test(note)).length, 2);
  noZeroWithoutValue(result.series);
});

test("targets that never started are counted as not collected", async () => {
  const fake = createFakeAzure({ override: ({ signal, hang }) => hang(signal) });
  const result = await source.collectSourceSnapshot(fake.manager(extraOrgs(5)), PERIOD, NOW, fastPacing(), { budgetMs: 200, concurrency: 1 });
  const notes = result.notes.filter((note) => BUDGET_NOTE.test(note));
  assert.equal(notes.length, 5);
  assert.equal(result.series.filter((entry) => entry.metric === "cost").length, 5);
});

test("health stays inside its budget: unfinished probes are skipped, not problems", async () => {
  const fake = createFakeAzure({ override: ({ method, url, signal, hang }) => (isGraph(url, method) ? hang(signal) : undefined) });
  const started = Date.now();
  const health = await source.collectSourceHealth(fake.manager(ownerOrgs()), NOW, fastPacing(), { budgetMs: 400 });
  assert.ok(Date.now() - started < 3000);
  assert.equal(fake.state.inFlight, 0);
  assert.equal(health.ok, true);
  assert.deepEqual(health.problems, []);
  const skipped = Object.entries(health.details).filter(([key, value]) => key.includes(".feature.") && value === "skipped: time budget exhausted");
  assert.ok(skipped.length >= 4);
  assert.equal(health.details[`vbss.${ownerOrgs()[0].subscriptionId}.feature.forecast`], "available");
  assert.equal(health.details[`vbss.${ownerOrgs()[0].subscriptionId}.costQueryOk`], true);
});

test("health with the credential check unfinished reports unknown, ok false and one class-only problem per org", async () => {
  const fake = createFakeAzure({ override: ({ url, signal, hang }) => (/^\/subscriptions\/[^/]+$/.test(url.pathname) ? hang(signal) : undefined) });
  const health = await source.collectSourceHealth(fake.manager(ownerOrgs()), NOW, fastPacing(), { budgetMs: 250 });
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
  assert.equal(health.problems.length, 2);
  for (const problem of health.problems) assert.match(problem, BUDGET_NOTE);
  const sub = ownerOrgs()[0].subscriptionId;
  assert.equal(health.details[`vbss.${sub}.authOk`], null);
  assert.equal(health.details[`vbss.${sub}.costQueryOk`], null);
  assert.equal(health.details[`vbss.${sub}.costError`], "skipped: time budget exhausted");
  for (const value of Object.values(health.details)) assert.ok(value === null || ["string", "number", "boolean"].includes(typeof value));
});

test("health runs its probes concurrently and reports every declared feature key", async () => {
  const fake = createFakeAzure({ latencyMs: 20 });
  const orgs = ownerOrgs();
  const manager = fake.manager(orgs);
  const started = Date.now();
  const health = await source.collectSourceHealth(manager, NOW, fastPacing());
  const elapsed = Date.now() - started;
  for (const org of orgs) {
    for (const { key } of featureKeys(org.key, org.subscriptionId, org)) {
      assert.ok(key in health.details, key);
    }
  }
  assert.ok(elapsed < 20 * fake.state.calls.length, `elapsed ${elapsed} for ${fake.state.calls.length} calls`);
});

test("featureKeys lists the keyvault probes only for the primary subscription", () => {
  const config = { subscriptionId: "main", keyVaults: ["kv-a", "kv-b"] };
  assert.deepEqual(
    featureKeys("o", "main", config).map((entry) => entry.key).slice(6),
    ["o.main.feature.keyvault.kv-a", "o.main.feature.keyvault.kv-b"]
  );
  assert.equal(featureKeys("o", "other", config).length, 6);
  assert.equal(featureKeys("o", "main", { subscriptionId: "main" }).at(-1).value, "off: AZURE_O_KEYVAULTS not set");
});

test("the default budgets are 90 s for the snapshot and 30 s for health", async () => {
  const { SNAPSHOT_BUDGET_MS, HEALTH_BUDGET_MS, MAX_CONCURRENCY } = await import("../src/deadline.js");
  assert.equal(SNAPSHOT_BUDGET_MS, 90000);
  assert.equal(HEALTH_BUDGET_MS, 30000);
  assert.equal(MAX_CONCURRENCY, 4);
});

test("health probes make a single attempt on 429: no sleep, throttled is reported but is not a problem", async () => {
  const settings = fastPacing();
  const slept = [];
  const sleep = settings.pacing.sleep;
  settings.pacing.sleep = async (ms) => {
    slept.push(ms);
    return sleep(ms);
  };
  const fake = createFakeAzure({
    override: ({ method, url }) =>
      method === "POST" && /\/providers\/microsoft\.costmanagement\/(query|forecast)$/i.test(url.pathname)
        ? { status: 429, headers: { "retry-after": "1" }, body: { error: { code: "TooManyRequests", message: "text" } } }
        : undefined,
  });
  const orgs = ownerOrgs().slice(0, 1);
  const health = await source.collectSourceHealth(fake.manager(orgs), NOW, settings);
  const sub = orgs[0].subscriptionId;
  assert.deepEqual(slept, []);
  assert.equal(fake.state.calls.filter((call) => /costmanagement/i.test(call.path) && !/budgets$/i.test(call.path)).length, 2);
  assert.equal(health.details[`vbss.${sub}.feature.budgets`], "available");
  assert.equal(health.details[`vbss.${sub}.costQueryOk`], false);
  assert.equal(health.details[`vbss.${sub}.costError`], "throttled");
  assert.equal(health.details[`vbss.${sub}.feature.forecast`], "unavailable: throttled");
  assert.deepEqual(health.problems, []);
  assert.equal(health.ok, true);
});

test("the gate runs a probe once without retrying", async () => {
  const { createGate } = await import("../src/cost-gate.js");
  const settings = fastPacing();
  const gate = createGate(settings.pacing, "t", { sleep: async () => {} });
  let calls = 0;
  await assert.rejects(
    () =>
      gate.once(1, async () => {
        calls += 1;
        throw Object.assign(new Error("x"), { statusCode: 429 });
      }),
    { statusCode: 429 }
  );
  assert.equal(calls, 1);
  assert.equal(await gate.once(1, async () => "ok"), "ok");
});
