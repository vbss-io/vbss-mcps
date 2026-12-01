import { test } from "node:test";
import assert from "node:assert/strict";
import { BUDGETS_API_VERSION, budgetsUrl, collectBudgets, largestBudgets, MAX_BUDGETS, unknownBudgetSeries } from "../src/budgets.js";
import { AzureRestError } from "../src/errors.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { BUDGET_CONTACT, budgetItem, createFakeAzure, fastPacing, NOW, ownerOrgs } from "./fake-azure.js";
import { cliOrg, costResult, fakeClock, fakeRest, fastSettings, httpError, makeManager, SUB_A, SUB_B } from "./helpers.js";

const NO_TAG = { costTag: null, keyVaultExclude: null };
const PERIOD = { from: "2026-11-01", to: "2026-11-30" };
const WINDOW = { from: "2026-11-01", to: "2026-11-30" };
const LEAK = /owner\.contact|example\.test|contactEmails|contactRoles|actual80|notifications/i;

function budgetRest(items, { truncated = false, onPaged } = {}) {
  return fakeRest(async (method, url, rest) => {
    if (method === "POST") return { status: 204, body: null };
    if (method === "PAGED") {
      if (typeof items === "function") return items(url, rest);
      onPaged?.(url, rest);
      return { items, truncated };
    }
    return { status: 200, body: { value: [] } };
  });
}

function build(rest, settings = NO_TAG) {
  const { manager } = makeManager([cliOrg("demo", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost", "ServiceName", "BillingMonth", "Currency"], []),
    clients: () => (rest ? { rest } : {}),
  });
  return { manager, settings: fastSettings(settings) };
}

async function snapshot(rest, from = PERIOD.from, to = PERIOD.to) {
  const { manager, settings } = build(rest);
  return collectSourceSnapshot(manager, { from, to }, NOW, settings);
}

function only(result, metric) {
  return result.series.filter((series) => series.metric === metric);
}

function budgetSeries(result) {
  return result.series.filter((series) => series.metric.startsWith("cost_budget"));
}

function valueOf(result, metric, budget) {
  return only(result, metric).find((series) => series.dimensions.budget === budget)?.points[0];
}

test("two monthly budgets emit the five series with the month window and the budget currency", async () => {
  const rest = budgetRest([
    budgetItem("monthly-cap"),
    budgetItem("side-project", { amount: 50, currentSpend: { amount: 10, unit: "BRL" }, forecastSpend: { amount: 25, unit: "BRL" }, timeGrain: "BillingMonth" }),
  ]);
  const result = await snapshot(rest);
  assert.equal(budgetSeries(result).length, 10);
  const cap = only(result, "cost_budget").find((series) => series.dimensions.budget === "monthly-cap");
  assert.deepEqual(cap.dimensions, { organization: "demo", subscriptionId: SUB_A, budget: "monthly-cap" });
  assert.equal(cap.unit, "USD");
  assert.deepEqual(cap.points, [{ ...WINDOW, value: 100, completeness: "complete" }]);
  assert.deepEqual(valueOf(result, "cost_budget_spent", "monthly-cap"), { ...WINDOW, value: 40, completeness: "partial" });
  assert.deepEqual(valueOf(result, "cost_budget_forecast", "monthly-cap"), { ...WINDOW, value: 120, completeness: "partial" });
  assert.deepEqual(valueOf(result, "cost_budget_used_percent", "monthly-cap"), { ...WINDOW, value: 40, completeness: "partial" });
  assert.deepEqual(valueOf(result, "cost_budget_forecast_percent", "monthly-cap"), { ...WINDOW, value: 120, completeness: "partial" });
  const side = only(result, "cost_budget_forecast").find((series) => series.dimensions.budget === "side-project");
  assert.equal(side.unit, "BRL");
  assert.equal(only(result, "cost_budget_used_percent")[0].unit, "percent");
  assert.equal(valueOf(result, "cost_budget_forecast_percent", "side-project").value, 50);
  assert.equal(result.notes.some((note) => /budget/.test(note)), false);
});

test("the request is a gated paged GET on the subscription with the exported api version and no client retry", async () => {
  const rest = budgetRest([budgetItem("monthly-cap")]);
  await snapshot(rest);
  const call = rest.calls.find((entry) => entry.method === "PAGED");
  assert.equal(call.url, budgetsUrl(SUB_A));
  assert.match(call.url, new RegExp(`^https://management\\.azure\\.com/subscriptions/${SUB_A}/providers/Microsoft\\.CostManagement/budgets\\?api-version=${BUDGETS_API_VERSION}$`));
  assert.match(BUDGETS_API_VERSION, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(call.rest[0].maxRetries, 0);
  assert.equal(call.rest[0].maxPages, 3);
  assert.equal(call.rest[0].resource, "cost budgets");
  assert.equal(rest.calls.filter((entry) => entry.method === "PAGED").length, 1);
});

test("a throttled budget request is retried by the gate like the forecast call", async () => {
  let attempts = 0;
  const rest = budgetRest(() => {
    attempts += 1;
    if (attempts === 1) throw httpError(429);
    return { items: [budgetItem("monthly-cap")], truncated: false };
  });
  const clock = fakeClock();
  const { manager } = makeManager([cliOrg("demo", [SUB_A])], {
    usage: async () => costResult(["PreTaxCost", "ServiceName", "BillingMonth", "Currency"], []),
    clients: () => ({ rest }),
  });
  const result = await collectSourceSnapshot(manager, PERIOD, NOW, fastSettings(NO_TAG, clock));
  assert.equal(attempts, 2);
  assert.ok(clock.slept.length > 0);
  assert.equal(valueOf(result, "cost_budget", "monthly-cap").value, 100);
});

test("a missing forecastSpend leaves the forecast and its percent null with unknown completeness", async () => {
  const rest = budgetRest([budgetItem("monthly-cap", { forecastSpend: undefined })]);
  const result = await snapshot(rest);
  const unknown = { ...WINDOW, value: null, completeness: "unknown" };
  assert.deepEqual(valueOf(result, "cost_budget_forecast", "monthly-cap"), unknown);
  assert.deepEqual(valueOf(result, "cost_budget_forecast_percent", "monthly-cap"), unknown);
  assert.equal(valueOf(result, "cost_budget_forecast", "monthly-cap").value, null);
  assert.equal(valueOf(result, "cost_budget_used_percent", "monthly-cap").value, 40);
  assert.equal(only(result, "cost_budget_forecast")[0].unit, "USD");
});

test("the unit falls back to the forecast unit and then to unknown", async () => {
  const fromForecast = await snapshot(budgetRest([budgetItem("monthly-cap", { currentSpend: undefined })]));
  assert.equal(only(fromForecast, "cost_budget")[0].unit, "USD");
  assert.equal(valueOf(fromForecast, "cost_budget_spent", "monthly-cap").value, null);
  const none = await snapshot(budgetRest([budgetItem("monthly-cap", { currentSpend: undefined, forecastSpend: undefined })]));
  assert.equal(only(none, "cost_budget")[0].unit, "unknown");
  const odd = await snapshot(budgetRest([budgetItem("monthly-cap", { currentSpend: { amount: 1, unit: "usd dollars" }, forecastSpend: { amount: 2, unit: 5 } })]));
  assert.equal(only(odd, "cost_budget")[0].unit, "unknown");
});

test("a zero or absent amount reports the amount as is and never a percent", async () => {
  const rest = budgetRest([budgetItem("zero-cap", { amount: 0 }), budgetItem("blank-cap", { amount: undefined }), budgetItem("text-cap", { amount: "100" })]);
  const result = await snapshot(rest);
  assert.deepEqual(valueOf(result, "cost_budget", "zero-cap"), { ...WINDOW, value: 0, completeness: "complete" });
  const unknown = { ...WINDOW, value: null, completeness: "unknown" };
  assert.deepEqual(valueOf(result, "cost_budget", "blank-cap"), unknown);
  assert.deepEqual(valueOf(result, "cost_budget", "text-cap"), unknown);
  for (const name of ["zero-cap", "blank-cap", "text-cap"]) {
    assert.deepEqual(valueOf(result, "cost_budget_used_percent", name), unknown);
    assert.deepEqual(valueOf(result, "cost_budget_forecast_percent", name), unknown);
    assert.equal(valueOf(result, "cost_budget_spent", name).value, 40);
  }
});

test("a non-monthly grain emits only cost_budget with the grain dimension and one note", async () => {
  const rest = budgetRest([
    budgetItem("quarter-cap", { timeGrain: "Quarterly", amount: 300 }),
    budgetItem("year-cap", { timeGrain: "Annually", amount: 1200 }),
    budgetItem("odd-cap", { timeGrain: "Weekly", amount: 5 }),
    budgetItem("month-cap", { timeGrain: "Monthly", amount: 10 }),
  ]);
  const result = await snapshot(rest);
  const budgets = only(result, "cost_budget");
  const grain = (name) => budgets.find((series) => series.dimensions.budget === name).dimensions;
  assert.deepEqual(grain("quarter-cap"), { organization: "demo", subscriptionId: SUB_A, budget: "quarter-cap", grain: "Quarterly" });
  assert.equal(grain("year-cap").grain, "Annually");
  assert.equal(grain("odd-cap").grain, "other");
  assert.equal(grain("month-cap").grain, undefined);
  for (const metric of ["cost_budget_spent", "cost_budget_forecast", "cost_budget_used_percent", "cost_budget_forecast_percent"]) {
    assert.deepEqual(only(result, metric).map((series) => series.dimensions.budget), ["month-cap"]);
  }
  assert.deepEqual(
    result.notes.filter((note) => /non-monthly/.test(note)),
    [`demo/${SUB_A}: 3 cost budget(s) with a non-monthly time grain reported as cost_budget only`]
  );
});

test("a budget scoped by filter is still emitted with scoped true; an empty filter is not scoped", async () => {
  const rest = budgetRest([
    budgetItem("tagged-cap", { filter: { tags: { name: "project", operator: "In", values: ["maple"] } } }),
    budgetItem("group-cap", { filter: { and: [{ dimensions: { name: "ResourceGroupName", operator: "In", values: ["rg-main"] } }] } }),
    budgetItem("plain-cap", { filter: { tags: null, dimensions: { values: [] } } }),
    budgetItem("bare-cap"),
  ]);
  const result = await snapshot(rest);
  const dims = (name) => only(result, "cost_budget").find((series) => series.dimensions.budget === name).dimensions;
  assert.equal(dims("tagged-cap").scoped, "true");
  assert.equal(dims("group-cap").scoped, "true");
  assert.equal("scoped" in dims("plain-cap"), false);
  assert.equal("scoped" in dims("bare-cap"), false);
  assert.equal(only(result, "cost_budget_forecast_percent").filter((series) => series.dimensions.scoped === "true").length, 2);
  assert.doesNotMatch(JSON.stringify(result), /rg-main|maple|ResourceGroupName/);
});

test("no configured budget emits no series and exactly one note; other categories are ignored", async () => {
  for (const items of [[], [budgetItem("reservation", { category: "ReservationUtilization" }), { name: "bare" }]]) {
    const result = await snapshot(budgetRest(items));
    assert.equal(budgetSeries(result).length, 0);
    assert.deepEqual(
      result.notes.filter((note) => /budget/.test(note)),
      [`demo/${SUB_A}: no cost budget is configured for this subscription`]
    );
  }
});

test("a permission error gives an unknown placeholder series and the standard class note with the role", async () => {
  const rest = budgetRest(() => {
    throw new AzureRestError("permission denied (cost budgets)", 403);
  });
  const result = await snapshot(rest);
  const series = budgetSeries(result);
  assert.equal(series.length, 1);
  assert.equal(series[0].metric, "cost_budget");
  assert.equal(series[0].unit, "unknown");
  assert.deepEqual(series[0].dimensions, { organization: "demo", subscriptionId: SUB_A, budget: "*" });
  assert.deepEqual(series[0].points, [{ ...WINDOW, value: null, completeness: "unknown" }]);
  assert.ok(result.notes.includes(`demo/${SUB_A}: cost budgets unavailable: permission denied (cost budgets) (missing role: Cost Management Reader)`));
});

test("an unexpected failure never throws out of the collector and leaks nothing", async () => {
  const rest = budgetRest(() => {
    throw new TypeError("boom with secret internals bob@example.com");
  });
  const result = await snapshot(rest);
  assert.equal(only(result, "cost_budget")[0].dimensions.budget, "*");
  assert.ok(result.notes.some((note) => note.includes("cost budgets unavailable: azure error")));
  assert.doesNotMatch(JSON.stringify(result), /secret internals|bob@example/);
});

test("a malformed body is tolerated: junk items are skipped and a missing list reads as none", async () => {
  const junk = await snapshot(budgetRest(["x", null, 5, [], { name: "a" }, { name: "b", properties: "oops" }, { name: "c", properties: { category: 7 } }]));
  assert.equal(budgetSeries(junk).length, 0);
  assert.ok(junk.notes.some((note) => note.includes("no cost budget is configured")));
  const noList = await snapshot(budgetRest(() => ({ items: undefined, truncated: false })));
  assert.equal(only(noList, "cost_budget")[0].dimensions.budget, "*");
  assert.ok(noList.notes.some((note) => note.includes("cost budgets unavailable")));
  const mixed = await snapshot(budgetRest([budgetItem("monthly-cap", { currentSpend: "x", forecastSpend: [], amount: Infinity }), budgetItem("ok-cap")]));
  assert.equal(valueOf(mixed, "cost_budget", "ok-cap").value, 100);
  assert.equal(valueOf(mixed, "cost_budget", "monthly-cap").value, null);
});

test("budget names pass the same safe-text rule as other names and are capped at 64 characters", async () => {
  const long = Array.from({ length: 6 }, () => "a".repeat(12)).join(" ");
  const rest = budgetRest([
    budgetItem("Monthly Cap (prod)"),
    budgetItem("owner@example.test", { amount: 90 }),
    budgetItem(long, { amount: 80 }),
    budgetItem("line\nbreak", { amount: 70 }),
    { name: 12, properties: budgetItem("x").properties },
  ]);
  const result = await snapshot(rest);
  const names = only(result, "cost_budget").map((series) => series.dimensions.budget).sort();
  assert.deepEqual(names, ["(invalid name)", "(invalid name)", "(invalid name)", "Monthly Cap (prod)", long.slice(0, 64)].sort());
  assert.doesNotMatch(JSON.stringify(result), /example\.test|line/);
});

test("the paging cap is 3 pages and a longer list is noted as truncated", async () => {
  const requests = [];
  const fake = createFakeAzure({
    override: ({ url }) => {
      if (!/\/providers\/microsoft\.costmanagement\/budgets$/i.test(url.pathname)) return undefined;
      requests.push(url.toString());
      const page = requests.length;
      return {
        status: 200,
        body: {
          value: [budgetItem(`cap-${page}`, { amount: page * 10 })],
          nextLink: `https://management.azure.com${url.pathname}?api-version=${BUDGETS_API_VERSION}&$skiptoken=p${page}`,
        },
      };
    },
  });
  const orgs = ownerOrgs().slice(0, 1);
  const result = await collectSourceSnapshot(fake.manager(orgs), PERIOD, NOW, fastPacing());
  assert.equal(requests.length, 3);
  assert.deepEqual(
    only(result, "cost_budget").map((series) => series.dimensions.budget).sort(),
    ["cap-1", "cap-2", "cap-3"]
  );
  assert.ok(result.notes.includes(`vbss/${SUB_A}: cost budget list truncated after 3 pages, some budgets are missing`));
});

test("a next link to another collection is not followed", async () => {
  const requests = [];
  const fake = createFakeAzure({
    override: ({ url }) => {
      if (!/\/providers\/microsoft\.costmanagement\/budgets$/i.test(url.pathname)) return undefined;
      requests.push(url.toString());
      return { status: 200, body: { value: [budgetItem("monthly-cap")], nextLink: "https://example.test/elsewhere?x=1" } };
    },
  });
  const result = await collectSourceSnapshot(fake.manager(ownerOrgs().slice(0, 1)), PERIOD, NOW, fastPacing());
  assert.equal(requests.length, 1);
  assert.equal(only(result, "cost_budget").length, 1);
  assert.equal(result.notes.some((note) => /truncated/.test(note) && /budget/.test(note)), false);
});

test("more than 20 budgets keep the 20 largest by amount and say so", async () => {
  const items = Array.from({ length: 25 }, (_, index) => budgetItem(`cap-${String(index + 1).padStart(2, "0")}`, { amount: (index + 1) * 10 }));
  const result = await snapshot(budgetRest(items));
  const kept = only(result, "cost_budget").map((series) => series.dimensions.budget).sort();
  assert.equal(kept.length, MAX_BUDGETS);
  assert.deepEqual(kept, items.slice(5).map((item) => item.name).sort());
  assert.ok(result.notes.includes(`demo/${SUB_A}: 25 cost budgets found, kept the 20 largest by amount`));
  assert.equal(budgetSeries(result).length, 100);
});

test("largestBudgets orders by amount with the name as a stable tie-break and treats a missing amount as the smallest", () => {
  const input = [
    { name: "b", amount: 5 },
    { name: "a", amount: 5 },
    { name: "n", amount: null },
    { name: "z", amount: 9 },
  ];
  assert.deepEqual(largestBudgets(input).kept.map((budget) => budget.name), ["z", "a", "b", "n"]);
  assert.equal(largestBudgets(input).dropped, 0);
});

test("a range without today emits nothing and does not call the API", async () => {
  const rest = budgetRest([budgetItem("monthly-cap")]);
  const result = await snapshot(rest, "2026-09-01", "2026-09-30");
  assert.equal(budgetSeries(result).length, 0);
  assert.equal(result.notes.some((note) => /budget/.test(note)), false);
  assert.equal(rest.calls.some((entry) => entry.method === "PAGED"), false);
  const future = await snapshot(rest, "2026-12-01", "2026-12-31");
  assert.equal(budgetSeries(future).length, 0);
});

test("a snapshot without a rest client emits no budget series and no note", async () => {
  const result = await snapshot(null);
  assert.equal(budgetSeries(result).length, 0);
  assert.equal(result.notes.some((note) => /budget/.test(note)), false);
});

test("a hung budget request is abandoned at the deadline as an unknown placeholder, never as zero", async () => {
  const fake = createFakeAzure({
    override: ({ url, signal, hang }) => (/\/providers\/microsoft\.costmanagement\/budgets$/i.test(url.pathname) ? hang(signal) : undefined),
  });
  const result = await collectSourceSnapshot(fake.manager(ownerOrgs().slice(0, 1)), PERIOD, NOW, fastPacing(), { budgetMs: 400 });
  assert.equal(fake.state.inFlight, 0);
  const budgets = budgetSeries(result);
  assert.equal(budgets.length, 1);
  assert.deepEqual(budgets[0].dimensions, { organization: "vbss", subscriptionId: SUB_A, budget: "*" });
  assert.deepEqual(budgets[0].points[0], { ...WINDOW, value: null, completeness: "unknown" });
  assert.ok(result.notes.some((note) => /^vbss: time budget exhausted \(\d+ not collected\)$/.test(note)));
});

test("unknownBudgetSeries needs a rest client and a range that includes today", () => {
  const base = { org: "demo", subscriptionId: SUB_A, fromDate: new Date("2026-11-01T00:00:00Z"), toDate: new Date("2026-11-30T00:00:00Z"), now: NOW, todayKey: "2026-11-18" };
  assert.equal(unknownBudgetSeries({ ...base, clients: {} }).length, 0);
  assert.equal(unknownBudgetSeries({ ...base, clients: { rest: {} }, toDate: new Date("2026-11-10T00:00:00Z") }).length, 0);
  assert.equal(unknownBudgetSeries({ ...base, clients: { rest: {} } }).length, 1);
});

test("contact emails and notification settings never reach the snapshot, the notes or the health", async () => {
  const withContacts = budgetItem("monthly-cap", {
    notifications: {
      actual80: { enabled: true, threshold: 80, contactEmails: [BUDGET_CONTACT, "second.contact@example.test"], contactRoles: ["Owner"], contactGroups: ["/subscriptions/x/actionGroups/ag"], locale: "en-us" },
      forecast100: { enabled: true, threshold: 100, thresholdType: "Forecasted", contactEmails: ["third.contact@example.test"] },
    },
  });
  const fake = createFakeAzure({
    override: ({ url }) =>
      /\/providers\/microsoft\.costmanagement\/budgets$/i.test(url.pathname)
        ? { status: 200, body: { value: [withContacts, budgetItem("scoped-cap", { filter: { tags: { name: "owner.contact@example.test", values: ["x"] } } })] } }
        : undefined,
  });
  const orgs = ownerOrgs();
  const manager = fake.manager(orgs);
  const snapshotResult = await collectSourceSnapshot(manager, PERIOD, NOW, fastPacing());
  const healthResult = await collectSourceHealth(manager, NOW, fastPacing());
  assert.ok(only(snapshotResult, "cost_budget").length >= 2);
  for (const output of [snapshotResult, healthResult]) assert.doesNotMatch(JSON.stringify(output), LEAK);
  assert.doesNotMatch(JSON.stringify(snapshotResult), /second\.contact|third\.contact|actionGroups|en-us/);
});

test("a failing budget request never leaks the raw error body", async () => {
  const RAW = "The client bob@example.com with object id 7c0d3f9e-aaaa-bbbb-cccc-SECRETTEXT does not have authorization";
  const fake = createFakeAzure({
    override: ({ url }) =>
      /\/providers\/microsoft\.costmanagement\/budgets$/i.test(url.pathname)
        ? { status: 403, body: { error: { code: "AuthorizationFailed", message: RAW } } }
        : undefined,
  });
  const manager = fake.manager(ownerOrgs());
  const result = await collectSourceSnapshot(manager, PERIOD, NOW, fastPacing());
  const health = await collectSourceHealth(manager, NOW, fastPacing());
  assert.doesNotMatch(JSON.stringify([result, health]), /bob@example|7c0d3f9e|SECRETTEXT|does not have authorization/);
  assert.ok(result.notes.some((note) => note.includes("cost budgets unavailable: permission denied (cost budgets) (missing role: Cost Management Reader)")));
  assert.equal(health.details[`vbss.${SUB_A}.feature.budgets`], "unavailable: permission denied (cost budgets)");
  assert.equal(health.details[`vbss.${SUB_A}.feature.budgets.role`], "Cost Management Reader");
  assert.equal(health.ok, true);
  assert.deepEqual(health.problems, []);
});

test("health reports the budgets feature as available, unavailable or off", async () => {
  const fake = createFakeAzure();
  const manager = fake.manager(ownerOrgs());
  const health = await collectSourceHealth(manager, NOW, fastPacing());
  assert.equal(health.details[`vbss.${SUB_A}.feature.budgets`], "available");
  assert.equal(health.details[`sponsor.${SUB_B}.feature.budgets`], "available");
  const bare = build(null);
  const off = await collectSourceHealth(bare.manager, NOW, bare.settings);
  assert.equal(off.details[`demo.${SUB_A}.feature.budgets`], "off: rest client unavailable");
});

test("collectBudgets returns nothing for a context without rest", async () => {
  const out = await collectBudgets({ clients: {} });
  assert.deepEqual(out, { series: [], notes: [] });
});
