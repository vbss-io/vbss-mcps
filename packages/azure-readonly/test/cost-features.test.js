import { test } from "node:test";
import assert from "node:assert/strict";
import { AzureRestError } from "../src/errors.js";
import { collectSourceSnapshot } from "../src/source.js";
import { buildBreakdownQuery } from "../src/cost.js";
import { cliOrg, costResult, fakeRest, fastSettings, httpError, makeManager, SUB_A, SUB_B } from "./helpers.js";

const NOW = new Date("2026-11-18T12:00:00Z");
const SETTINGS = { costTag: "project", keyVaultExclude: null };
const NO_TAG = { costTag: null, keyVaultExclude: null };

function creditRows(values, first = "2026-08") {
  const [year, month] = first.split("-").map(Number);
  return values.map((value, index) => {
    const date = new Date(Date.UTC(year, month - 1 + index, 1));
    return [value, `${date.toISOString().slice(0, 7)}-01T00:00:00`, "BRL"];
  });
}

function router({ services = [], tags, credit, partial, daily, onCall } = {}) {
  return async (_org, scope, definition) => {
    onCall?.(scope, definition);
    const grouping = definition.dataset.grouping?.[0];
    if (grouping?.type === "TagKey") {
      if (tags instanceof Error) throw tags;
      return costResult(["PreTaxCost", "TagKey", "TagValue", "BillingMonth", "Currency"], tags ?? []);
    }
    if (definition.dataset.granularity === "None") {
      if (partial instanceof Error) throw partial;
      return costResult(["PreTaxCost", "Currency"], partial ?? []);
    }
    if (definition.dataset.granularity === "Monthly" && !definition.dataset.grouping) {
      if (credit instanceof Error) throw credit;
      return costResult(["PreTaxCost", "BillingMonth", "Currency"], credit ?? []);
    }
    if (definition.dataset.granularity === "Daily") {
      if (daily instanceof Error) throw daily;
      return costResult(["PreTaxCost", "UsageDate", "Currency"], daily ?? []);
    }
    return costResult(["PreTaxCost", "ServiceName", "BillingMonth", "Currency"], services);
  };
}

function only(snapshot, metric) {
  return snapshot.series.filter((series) => series.metric === metric);
}

async function snapshot(manager, from = "2026-11-01", to = "2026-11-30", settings = NO_TAG) {
  return collectSourceSnapshot(manager, { from, to }, NOW, fastSettings(settings));
}

const CREDIT = { start: "2026-08-01", end: "2026-11-29", initial: 1000, currency: "BRL" };

test("credit series: exact days remaining, partial consumed and remaining estimates", async () => {
  const calls = [];
  const { manager } = makeManager([cliOrg("acme", [SUB_A, SUB_B], { credit: CREDIT })], {
    usage: router({ credit: creditRows([100, 100, 100, 100]), onCall: (scope, definition) => calls.push({ scope, definition }) }),
  });
  const result = await snapshot(manager);
  const days = only(result, "credit_days_remaining");
  assert.equal(days.length, 1);
  assert.deepEqual(days[0].dimensions, { organization: "acme", subscriptionId: SUB_A });
  assert.equal(days[0].unit, "days");
  assert.deepEqual(days[0].points, [{ from: "2026-11-18", to: "2026-11-18", value: 11, completeness: "complete" }]);
  const consumed = only(result, "credit_consumed_estimate")[0];
  assert.equal(consumed.unit, "BRL");
  assert.deepEqual(consumed.points[0], { from: "2026-11-18", to: "2026-11-18", value: 400, completeness: "partial" });
  const remaining = only(result, "credit_remaining_estimate")[0];
  assert.deepEqual(remaining.points[0], { from: "2026-11-18", to: "2026-11-18", value: 600, completeness: "partial" });
  const query = calls.find((call) => call.definition.dataset.granularity === "Monthly" && !call.definition.dataset.grouping);
  assert.equal(query.scope, `subscriptions/${SUB_A}`);
  assert.equal(query.definition.type, "ActualCost");
  assert.equal(query.definition.timePeriod.from.toISOString(), "2026-08-01T00:00:00.000Z");
  assert.equal(query.definition.timePeriod.to.toISOString(), "2026-11-18T23:59:59.000Z");
  assert.equal(query.definition.dataset.grouping, undefined);
});

test("credit remaining is null on currency mismatch and when the initial amount is missing", async () => {
  const mismatch = makeManager([cliOrg("acme", [SUB_A], { credit: { ...CREDIT, currency: "USD" } })], {
    usage: router({ credit: creditRows([100, 100, 100, 100]) }),
  });
  const result = await snapshot(mismatch.manager);
  const remaining = only(result, "credit_remaining_estimate")[0];
  assert.equal(remaining.points[0].value, null);
  assert.equal(remaining.points[0].completeness, "unknown");
  assert.equal(only(result, "credit_consumed_estimate")[0].points[0].value, 400);
  assert.ok(result.notes.some((note) => note.includes("credit currency USD does not match the cost currency BRL")));

  const noInitial = makeManager([cliOrg("acme", [SUB_A], { credit: { ...CREDIT, initial: null } })], {
    usage: router({ credit: creditRows([100, 100, 100, 100]) }),
  });
  const withoutInitial = await snapshot(noInitial.manager);
  assert.equal(only(withoutInitial, "credit_remaining_estimate").length, 0);
  assert.equal(only(withoutInitial, "credit_consumed_estimate")[0].unit, "BRL");
});

test("credit currency not configured is assumed to match the cost currency and noted", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A], { credit: { ...CREDIT, currency: null } })], {
    usage: router({ credit: creditRows([100, 50, 50, 50]) }),
  });
  const result = await snapshot(manager);
  assert.equal(only(result, "credit_remaining_estimate")[0].points[0].value, 750);
  assert.ok(result.notes.some((note) => note.includes("assumed to be in the cost currency BRL")));
});

test("credit remaining never goes below zero and consumption stops at the end date", async () => {
  const calls = [];
  const { manager } = makeManager([cliOrg("acme", [SUB_A], { credit: { ...CREDIT, end: "2026-11-10" } })], {
    usage: router({ credit: creditRows([300, 300, 400]), partial: [[500, "BRL"]], onCall: (_scope, definition) => calls.push(definition) }),
  });
  const result = await snapshot(manager);
  assert.equal(only(result, "credit_days_remaining")[0].points[0].value, 0);
  assert.equal(only(result, "credit_remaining_estimate")[0].points[0].value, 0);
  const query = calls.find((definition) => definition.dataset.granularity === "None");
  assert.equal(query.timePeriod.from.toISOString(), "2026-11-01T00:00:00.000Z");
  assert.equal(query.timePeriod.to.toISOString(), "2026-11-10T23:59:59.000Z");
});

test("credit series for a past period are complete and computed as of the period end", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A], { credit: CREDIT })], {
    usage: router({ credit: creditRows([100, 100, 100]) }),
  });
  const result = await snapshot(manager, "2026-10-01", "2026-10-31");
  assert.deepEqual(only(result, "credit_days_remaining")[0].points[0], {
    from: "2026-10-31",
    to: "2026-10-31",
    value: 29,
    completeness: "complete",
  });
  assert.equal(only(result, "credit_consumed_estimate")[0].points[0].completeness, "complete");
});

test("credit series are skipped for periods entirely in the future and unknown before the start date", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A], { credit: CREDIT })], { usage: router() });
  const future = await snapshot(manager, "2026-12-01", "2026-12-31");
  assert.equal(only(future, "credit_days_remaining").length, 0);

  const notStarted = makeManager([cliOrg("acme", [SUB_A], { credit: { ...CREDIT, start: "2026-12-01", end: "2026-12-31" } })], {
    usage: router({ credit: creditRows([1]) }),
  });
  const result = await snapshot(notStarted.manager);
  assert.equal(only(result, "credit_consumed_estimate")[0].points[0].value, null);
  assert.equal(only(result, "credit_remaining_estimate")[0].points[0].completeness, "unknown");
  assert.equal(only(result, "credit_days_remaining")[0].points[0].value, 43);
});

test("credit consumed stays unknown when the cost query fails or returns nothing", async () => {
  const failing = makeManager([cliOrg("acme", [SUB_A], { credit: CREDIT })], {
    usage: router({ credit: httpError(403) }),
  });
  const result = await snapshot(failing.manager);
  assert.equal(only(result, "credit_consumed_estimate")[0].points[0].value, null);
  assert.equal(only(result, "credit_consumed_estimate")[0].unit, "BRL");
  assert.ok(result.notes.some((note) => note.includes("credit consumed estimate unavailable: permission denied (cost management) (missing role: Cost Management Reader)")));
  assert.doesNotMatch(JSON.stringify(result.notes), /secret body text/);

  const empty = makeManager([cliOrg("acme", [SUB_A], { credit: { start: "2026-08-01", end: null, initial: null, currency: null } })], {
    usage: router({ credit: [] }),
  });
  const noRows = await snapshot(empty.manager);
  assert.equal(only(noRows, "credit_consumed_estimate")[0].points[0].value, null);
  assert.equal(only(noRows, "credit_consumed_estimate")[0].unit, "unknown");
  assert.equal(only(noRows, "credit_days_remaining").length, 0);
});

test("credit only with an end date emits just the days remaining", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A], { credit: { start: null, end: "2026-11-29", initial: null, currency: null } })], {
    usage: router(),
  });
  const result = await snapshot(manager);
  assert.equal(only(result, "credit_days_remaining").length, 1);
  assert.equal(only(result, "credit_consumed_estimate").length, 0);
});

test("cost by tag groups by TagKey, strips the key prefix and keeps an explicit untagged bucket", async () => {
  const calls = [];
  const tags = [
    [10, "project", "maple-kit", "2026-10-01T00:00:00", "BRL"],
    [4, "project", "project$maple-kit", "2026-10-01T00:00:00", "BRL"],
    [5, "project", "", "2026-10-01T00:00:00", "BRL"],
    [7, "project", null, "2026-11-01T00:00:00", "BRL"],
    [3, "project", "retro", "2026-11-01T00:00:00", "BRL"],
  ];
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: router({ tags, onCall: (_scope, definition) => calls.push(definition) }),
  });
  const result = await snapshot(manager, "2026-10-01", "2026-11-30", SETTINGS);
  const series = only(result, "cost_by_tag");
  assert.deepEqual(
    series.map((entry) => entry.dimensions.tagValue),
    ["maple-kit", "retro", "untagged"]
  );
  const menu = series.find((entry) => entry.dimensions.tagValue === "maple-kit");
  assert.deepEqual(menu.dimensions, { organization: "acme", subscriptionId: SUB_A, tagKey: "project", tagValue: "maple-kit" });
  assert.deepEqual(menu.points.map((p) => [p.value, p.completeness]), [[14, "complete"], [null, "unknown"]]);
  const untagged = series.find((entry) => entry.dimensions.tagValue === "untagged");
  assert.deepEqual(untagged.points.map((p) => p.value), [5, 7]);
  for (const entry of series) assert.equal(typeof entry.dimensions.tagValue, "string");
  const tagQuery = calls.find((definition) => definition.dataset.grouping?.[0]?.type === "TagKey");
  assert.deepEqual(tagQuery.dataset.grouping, [{ name: "project", type: "TagKey" }]);
  assert.equal(tagQuery.dataset.granularity, "Monthly");
});

test("cost by tag is off when AZURE_COST_TAG is empty, and failures become a note without series", async () => {
  const calls = [];
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: router({ onCall: (_scope, definition) => calls.push(definition) }),
  });
  await snapshot(manager, "2026-10-01", "2026-10-31", NO_TAG);
  assert.equal(calls.some((definition) => definition.dataset.grouping?.[0]?.type === "TagKey"), false);

  const failing = makeManager([cliOrg("acme", [SUB_A])], { usage: router({ tags: httpError(500) }) });
  const result = await snapshot(failing.manager, "2026-10-01", "2026-10-31", SETTINGS);
  assert.equal(only(result, "cost_by_tag").length, 0);
  assert.ok(result.notes.some((note) => note.includes("cost by tag project unavailable: azure error 500")));
});

test("cost by tag notes truncation", async () => {
  let calls = 0;
  const { manager } = makeManager(
    [cliOrg("acme", [SUB_A])],
    {
      usage: async (_org, _scope, definition) => {
        if (definition.dataset.grouping?.[0]?.type === "TagKey") {
          return { ...costResult(["PreTaxCost", "TagValue", "BillingMonth"], [[1, "a", "2026-10-01T00:00:00"]]), nextLink: "https://example.com/other" };
        }
        calls += 1;
        return costResult(["PreTaxCost"], []);
      },
      next: async () => ({ status: 200, body: {} }),
    }
  );
  const result = await snapshot(manager, "2026-10-01", "2026-10-31", SETTINGS);
  assert.ok(result.notes.some((note) => note.includes("cost by tag project: Results are incomplete")));
  assert.ok(calls > 0);
});

test("buildBreakdownQuery accepts dimension names and typed groupings", () => {
  const query = buildBreakdownQuery({
    costType: "ActualCost",
    granularity: "None",
    groupBy: ["ServiceName", { type: "TagKey", name: "project" }],
    fromDate: new Date("2026-10-01T00:00:00Z"),
    toDate: new Date("2026-10-31T23:59:59Z"),
    columns: ["PreTaxCost"],
  });
  assert.deepEqual(query.dataset.grouping, [
    { name: "ServiceName", type: "Dimension" },
    { name: "project", type: "TagKey" },
  ]);
});

const FORECAST_COLUMNS = [{ name: "PreTaxCost" }, { name: "UsageDate" }, { name: "CostStatus" }, { name: "Currency" }];

test("forecast uses the Cost Management forecast and marks it partial", async () => {
  const rest = fakeRest(async () => ({
    status: 200,
    body: {
      properties: {
        columns: FORECAST_COLUMNS,
        rows: [
          [10, 20261101, "Actual", "BRL"],
          [12, 20261102, "Forecast", "BRL"],
        ],
      },
    },
  }));
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: router(),
    clients: () => ({ rest }),
  });
  const result = await snapshot(manager);
  const series = only(result, "cost_forecast_month_end");
  assert.equal(series.length, 1);
  assert.deepEqual(series[0].dimensions, { organization: "acme", subscriptionId: SUB_A, method: "forecast" });
  assert.equal(series[0].unit, "BRL");
  assert.deepEqual(series[0].points, [{ from: "2026-11-01", to: "2026-11-30", value: 22, completeness: "partial" }]);
  const [call] = rest.calls;
  assert.equal(call.method, "POST");
  assert.match(call.url, new RegExp(`/subscriptions/${SUB_A}/providers/Microsoft.CostManagement/forecast\\?api-version=2026-06-01$`));
  assert.equal(call.rest[0].includeActualCost, true);
  assert.equal(call.rest[0].timePeriod.from, "2026-11-01T00:00:00Z");
  assert.equal(call.rest[0].timePeriod.to, "2026-11-30T23:59:59Z");
  assert.equal(call.rest[0].dataset.granularity, "Daily");
});

test("forecast falls back to a run-rate when the offer returns no data", async () => {
  const rest = fakeRest(async () => ({ status: 204, body: null }));
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: router({ daily: [[10, 20261101, "BRL"], [20, 20261102, "BRL"], [30, 20261103, "BRL"]] }),
    clients: () => ({ rest }),
  });
  const result = await snapshot(manager);
  const series = only(result, "cost_forecast_month_end")[0];
  assert.equal(series.dimensions.method, "run-rate");
  assert.deepEqual(series.points[0], { from: "2026-11-01", to: "2026-11-30", value: 600, completeness: "partial" });
  assert.equal(series.unit, "BRL");
  assert.ok(result.notes.some((note) => note.includes("forecast returned no data for this offer, used run-rate")));
});

test("forecast falls back on permission errors and names the missing role", async () => {
  const rest = fakeRest(async () => {
    throw new AzureRestError("permission denied (cost forecast)", 403);
  });
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: router({ daily: [[10, 20261101, "BRL"]] }),
    clients: () => ({ rest }),
  });
  const result = await snapshot(manager);
  assert.equal(only(result, "cost_forecast_month_end")[0].dimensions.method, "run-rate");
  assert.ok(result.notes.some((note) => note.includes("cost forecast unavailable: permission denied (cost forecast) (missing role: Cost Management Reader), used run-rate")));
});

test("forecast without a rest client runs the run-rate silently and stays unknown without data", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], { usage: router({ daily: [] }) });
  const result = await snapshot(manager);
  const series = only(result, "cost_forecast_month_end")[0];
  assert.equal(series.dimensions.method, "run-rate");
  assert.deepEqual(series.points[0], { from: "2026-11-01", to: "2026-11-30", value: null, completeness: "unknown" });
  assert.equal(series.unit, "unknown");
  assert.ok(result.notes.some((note) => note.includes("no cost rows for the month, run-rate unknown")));
});

test("forecast reports a failing run-rate query and skips periods without today", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], { usage: router({ daily: httpError(429) }) });
  const result = await snapshot(manager);
  assert.equal(only(result, "cost_forecast_month_end")[0].points[0].value, null);
  assert.ok(result.notes.some((note) => note.includes("cost run-rate unavailable: throttled")));
  const past = await snapshot(manager, "2026-09-01", "2026-09-30");
  assert.equal(only(past, "cost_forecast_month_end").length, 0);
});

test("forecast ignores unusable forecast rows and a forecast body without properties", async () => {
  const rest = fakeRest(async () => ({ status: 200, body: { columns: FORECAST_COLUMNS, rows: [[null, 20261101, "Forecast", "BRL"]] } }));
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: router({ daily: [[null, 20261101, "BRL"], [8, 20261101, "BRL"]] }),
    clients: () => ({ rest }),
  });
  const result = await snapshot(manager);
  const series = only(result, "cost_forecast_month_end")[0];
  assert.equal(series.dimensions.method, "run-rate");
  assert.equal(series.points[0].value, 240);
});

test("cost features are isolated: one failing collector does not break the snapshot", async () => {
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: router({ services: [[5, "Storage", "2026-11-01T00:00:00", "BRL"]] }),
    clients: () => ({
      rest: {
        post: async () => {
          throw new TypeError("boom with secret internals");
        },
      },
    }),
  });
  const result = await snapshot(manager);
  assert.equal(only(result, "cost").length, 1);
  assert.equal(only(result, "cost_forecast_month_end")[0].dimensions.method, "run-rate");
  assert.doesNotMatch(JSON.stringify(result.notes), /secret internals/);
});
