import { test } from "node:test";
import assert from "node:assert/strict";
import { registerSourceTools } from "../src/source-tools.js";
import { isUnsupportedColumnError, parseRange } from "../src/cost.js";
import { badRequest, cliOrg, costResult, makeFakeServer, makeManager, parseText, SUB_A, SUB_B } from "./helpers.js";

const RICH = ["PreTaxCost", "CostUSD", "Cost", "CostInBillingCurrency"];

function setup(behaviour, orgs = [cliOrg("acme", [SUB_A, SUB_B])]) {
  const { manager, calls } = makeManager(orgs, { usage: behaviour });
  const server = makeFakeServer();
  registerSourceTools(server, manager);
  return { server, calls };
}

const ARGS = { organization: "acme", from: "2026-10-01", to: "2026-10-31", granularity: "None", costType: "ActualCost" };

test("get_cost_breakdown sends the rich aggregation set and reports every column", async () => {
  const { server, calls } = setup(async () =>
    costResult(
      [...RICH, "ServiceName", "Currency"],
      [[1.5, 1.5, 7.5, 7.5, "Storage", "BRL"]]
    )
  );
  const out = parseText(await server.call("get_cost_breakdown", { ...ARGS, groupBy: ["ServiceName"] }));
  assert.equal(calls.usage.length, 1);
  assert.deepEqual(Object.keys(calls.usage[0].definition.dataset.aggregation), RICH);
  assert.equal(calls.usage[0].scope, `subscriptions/${SUB_A}`);
  assert.equal(calls.usage[0].definition.type, "ActualCost");
  assert.equal(calls.usage[0].definition.timeframe, "Custom");
  assert.deepEqual(calls.usage[0].definition.dataset.grouping, [{ name: "ServiceName", type: "Dimension" }]);
  assert.equal(out.fellBack, false);
  assert.deepEqual(out.returnedColumns, RICH);
  assert.deepEqual(out.notAvailable, []);
  assert.equal(out.currency, "BRL");
  assert.deepEqual(out.rows[0], {
    PreTaxCost: 1.5,
    CostUSD: 1.5,
    Cost: 7.5,
    CostInBillingCurrency: 7.5,
    ServiceName: "Storage",
    Currency: "BRL",
  });
  assert.equal(out.query.timePeriod.from, "2026-10-01T00:00:00.000Z");
  assert.equal(out.query.timePeriod.to, "2026-10-31T23:59:59.000Z");
});

test("get_cost_breakdown falls back to PreTaxCost when the rich aggregation is rejected", async () => {
  const { server, calls } = setup(async (_org, _scope, definition) => {
    if (Object.keys(definition.dataset.aggregation).length > 1) {
      throw badRequest("Invalid query definition: column 'CostUSD' is not supported for this offer");
    }
    return costResult(["PreTaxCost", "Currency"], [[3, "USD"]]);
  });
  const out = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(calls.usage.length, 2);
  assert.equal(out.fellBack, true);
  assert.deepEqual(out.requestedColumns, ["PreTaxCost"]);
  assert.deepEqual(out.returnedColumns, ["PreTaxCost"]);
  assert.deepEqual(out.notAvailable, ["CostUSD", "Cost", "CostInBillingCurrency"]);
  assert.deepEqual(Object.keys(out.query.dataset.aggregation), ["PreTaxCost"]);
  assert.equal(out.currency, "USD");
  assert.equal(out.rowCount, 1);
});

test("get_cost_breakdown lists columns the API silently dropped as not available", async () => {
  const { server } = setup(async () => costResult(["PreTaxCost", "Cost", "Currency"], [[2, 9, "BRL"]]));
  const out = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(out.fellBack, false);
  assert.deepEqual(out.returnedColumns, ["PreTaxCost", "Cost"]);
  assert.deepEqual(out.notAvailable, ["CostUSD", "CostInBillingCurrency"]);
});

test("get_cost_breakdown does not fall back on unrelated errors", async () => {
  const forbidden = Object.assign(new Error("Forbidden"), { statusCode: 403 });
  const { server, calls } = setup(async () => {
    throw forbidden;
  });
  const result = await server.call("get_cost_breakdown", ARGS);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Forbidden/);
  assert.equal(calls.usage.length, 1);
});

test("get_cost_breakdown reports the error when the PreTaxCost-only retry also fails", async () => {
  const { server, calls } = setup(async () => {
    throw badRequest("Invalid column in query");
  });
  const result = await server.call("get_cost_breakdown", ARGS);
  assert.equal(result.isError, true);
  assert.equal(calls.usage.length, 2);
});

test("get_cost_breakdown handles an empty result without a currency", async () => {
  const { server } = setup(async () => costResult(["PreTaxCost"], []));
  const out = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(out.currency, null);
  assert.equal(out.rowCount, 0);
});

test("get_cost_breakdown targets a declared extra subscription and rejects undeclared ones", async () => {
  const { server, calls } = setup(async () => costResult(["PreTaxCost"], []));
  await server.call("get_cost_breakdown", { ...ARGS, subscriptionId: SUB_B, granularity: "Monthly", costType: "AmortizedCost" });
  assert.equal(calls.usage[0].scope, `subscriptions/${SUB_B}`);
  assert.equal(calls.usage[0].definition.type, "AmortizedCost");
  assert.equal(calls.usage[0].definition.dataset.granularity, "Monthly");
  const rejected = await server.call("get_cost_breakdown", { ...ARGS, subscriptionId: "33333333-3333-3333-3333-333333333333" });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /not declared for organization "acme"/);
  assert.equal(calls.usage.length, 1);
});

test("get_cost_breakdown rejects unknown orgs and bad ranges", async () => {
  const { server } = setup(async () => costResult(["PreTaxCost"], []));
  const unknown = await server.call("get_cost_breakdown", { ...ARGS, organization: "nope" });
  assert.match(unknown.content[0].text, /Organization "nope" not found/);
  const bad = await server.call("get_cost_breakdown", { ...ARGS, from: "not-a-date" });
  assert.match(bad.content[0].text, /Invalid date range/);
  const reversed = await server.call("get_cost_breakdown", { ...ARGS, from: "2026-10-31", to: "2026-10-01" });
  assert.match(reversed.content[0].text, /before from/);
});

test("get_cost_breakdown truncates oversized output", async () => {
  const rows = Array.from({ length: 4000 }, (_, i) => [i, `Resource-${i}-${"x".repeat(40)}`]);
  const { server } = setup(async () => costResult(["PreTaxCost", "ResourceId"], rows));
  const result = await server.call("get_cost_breakdown", { ...ARGS, groupBy: ["ResourceId"] });
  assert.match(result.content[0].text, /TRUNCATED/);
});

test("parseRange validates and extends date-only end dates to the end of the day", () => {
  assert.throws(() => parseRange("", "2026-01-01"), /required/);
  const { fromDate, toDate } = parseRange("2026-01-01", "2026-01-31");
  assert.equal(fromDate.toISOString(), "2026-01-01T00:00:00.000Z");
  assert.equal(toDate.toISOString(), "2026-01-31T23:59:59.000Z");
  assert.equal(parseRange("2026-01-01T00:00:00Z", "2026-01-02T10:00:00Z").toDate.toISOString(), "2026-01-02T10:00:00.000Z");
});

test("isUnsupportedColumnError only matches 400 column-style errors", () => {
  assert.equal(isUnsupportedColumnError(badRequest("The aggregation column Cost is not supported")), true);
  assert.equal(isUnsupportedColumnError(badRequest("Something else entirely")), false);
  assert.equal(isUnsupportedColumnError(Object.assign(new Error("column"), { statusCode: 500 })), false);
  assert.equal(isUnsupportedColumnError(undefined), false);
});
