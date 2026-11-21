import { test } from "node:test";
import assert from "node:assert/strict";
import { registerSourceTools } from "../src/source-tools.js";
import { isUnsupportedColumnError, parseRange, pickCurrency, MAX_PAGES } from "../src/cost.js";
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
  assert.match(result.content[0].text, /permission denied \(cost management\)/);
  assert.doesNotMatch(result.content[0].text, /Forbidden/);
  assert.equal(calls.usage.length, 1);
});

test("get_cost_breakdown reports the error when the PreTaxCost-only retry also fails", async () => {
  const { server, calls } = setup(async () => {
    throw badRequest("Invalid aggregation column CostUSD in query");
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

test("get_cost_breakdown does not fall back on cost-worded messages that name no requested column", async () => {
  for (const message of [
    "Cost data is not available for the requested timeframe",
    "Grouping count cannot exceed 2. Cost queries support at most two grouping columns.",
    "Dataset aggregation is required when grouping",
  ]) {
    const { server, calls } = setup(async () => {
      throw badRequest(message);
    });
    const result = await server.call("get_cost_breakdown", ARGS);
    assert.equal(result.isError, true, message);
    assert.equal(calls.usage.length, 1, message);
  }
});

test("get_cost_breakdown surfaces dimension, timeframe and grouping errors without a second query", async () => {
  for (const message of [
    "Invalid dimension name: Foo",
    "The timeframe 'Custom' is not supported for this scope",
    "grouping count exceeds 2",
    "Invalid query definition",
  ]) {
    const { server, calls } = setup(async () => {
      throw badRequest(message);
    });
    const result = await server.call("get_cost_breakdown", ARGS);
    assert.equal(result.isError, true, message);
    assert.equal(calls.usage.length, 1, message);
    assert.ok(result.content[0].text.includes("bad request"), message);
    assert.equal(result.content[0].text.includes(message), false, message);
  }
});

test("isUnsupportedColumnError matches requested cost columns and aggregation errors only", () => {
  for (const message of [
    "Invalid column CostUSD",
    "aggregation Cost not valid",
    "CostInBillingCurrency is unknown",
    "The column 'Cost' is not supported for this offer",
    "Cost column is not valid",
    "Cost aggregation is not supported",
  ]) {
    assert.equal(isUnsupportedColumnError(badRequest(message)), true, message);
  }
  for (const message of [
    "Invalid dimension name: Foo",
    "timeframe is not supported",
    "grouping count exceeds 2",
    "ActualCost type is not supported",
    "Cost Management is not available",
    "Invalid aggregation function",
    "column 'PreTaxCost' is not supported",
    "Cost data is not available for the requested timeframe",
    "Grouping count cannot exceed 2. Cost queries support at most two grouping columns.",
    "Dataset aggregation is required when grouping",
  ]) {
    assert.equal(isUnsupportedColumnError(badRequest(message)), false, message);
  }
});

test("pickCurrency skips empty and whitespace values and walks the fallback chain", () => {
  assert.equal(pickCurrency({ Currency: "", BillingCurrency: "BRL" }), "BRL");
  assert.equal(pickCurrency({ Currency: "  ", BillingCurrencyCode: " EUR " }), "EUR");
  assert.equal(pickCurrency({ Currency: "USD" }), "USD");
  assert.equal(pickCurrency({ Currency: "", BillingCurrency: null }), null);
  assert.equal(pickCurrency(undefined), null);
});

test("get_cost_breakdown reports a non-empty currency when the first row has an empty one", async () => {
  const { server } = setup(async () => costResult(["PreTaxCost", "Currency"], [[1, ""], [2, "BRL"]]));
  const out = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(out.currency, "BRL");
});

const NEXT = `https://management.azure.com/subscriptions/${SUB_A}/providers/Microsoft.CostManagement/query?api-version=2025-03-01&$skiptoken=abc`;

function pagedSetup(totalPages, extra = {}) {
  const { manager, calls } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => ({
      columns: [{ name: "PreTaxCost" }, { name: "ServiceName" }],
      rows: [[1, "P1"]],
      nextLink: totalPages > 1 ? NEXT : undefined,
    }),
    next: async (_url, _options, n) => ({
      status: "200",
      body: {
        properties: {
          columns: [{ name: "PreTaxCost" }, { name: "ServiceName" }],
          rows: [[1, `P${n + 1}`]],
          nextLink: n + 1 < totalPages ? `${NEXT}${n}` : undefined,
        },
      },
    }),
    ...extra,
  });
  const server = makeFakeServer();
  registerSourceTools(server, manager);
  return { server, calls };
}

test("get_cost_breakdown follows nextLink until exhausted and merges the rows", async () => {
  const { server, calls } = pagedSetup(3);
  const out = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(calls.usage.length, 1);
  assert.equal(calls.next.length, 2);
  assert.equal(calls.next[0].url, NEXT);
  assert.equal(calls.next[0].options.body.type, "ActualCost");
  assert.equal(out.rowCount, 3);
  assert.deepEqual(out.rows.map((r) => r.ServiceName), ["P1", "P2", "P3"]);
  assert.equal(out.pages, 3);
  assert.equal(out.truncated, false);
  assert.equal(out.notes, undefined);
});

test("get_cost_breakdown stops at the page cap and flags truncated", async () => {
  const { server, calls } = pagedSetup(1000);
  const out = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(MAX_PAGES, 20);
  assert.equal(out.pages, 20);
  assert.equal(calls.next.length, 19);
  assert.equal(out.rowCount, 20);
  assert.equal(out.truncated, true);
  assert.match(out.notes[0], /truncated after 20 pages/);
});

test("get_cost_breakdown retries a throttled next page and succeeds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const { server, calls } = pagedSetup(2, {
    next: async () => {
      attempts += 1;
      if (attempts < 3) return { status: "429", body: { error: { code: "429", message: "Too many requests" } } };
      return { status: "200", body: { properties: { columns: [{ name: "PreTaxCost" }, { name: "ServiceName" }], rows: [[1, "P2"]] } } };
    },
  });
  const pending = server.call("get_cost_breakdown", ARGS);
  for (let i = 0; i < 2; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(10000);
  }
  const out = parseText(await pending);
  assert.equal(calls.next.length, 3);
  assert.equal(out.pages, 2);
  assert.equal(out.truncated, false);
  assert.deepEqual(out.rows.map((r) => r.ServiceName), ["P1", "P2"]);
});

test("get_cost_breakdown honours Retry-After on a throttled next page", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const { server, calls } = pagedSetup(2, {
    next: async () => {
      attempts += 1;
      if (attempts === 1) return { status: "429", headers: { "retry-after": "2" }, body: {} };
      return { status: "200", body: { properties: { columns: [{ name: "PreTaxCost" }, { name: "ServiceName" }], rows: [[1, "P2"]] } } };
    },
  });
  const pending = server.call("get_cost_breakdown", ARGS);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.next.length, 1);
  t.mock.timers.tick(1);
  const out = parseText(await pending);
  assert.equal(calls.next.length, 2);
  assert.equal(out.rowCount, 2);
});

test("get_cost_breakdown fails a persistently throttled next page after the retry budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { server, calls } = pagedSetup(2, {
    next: async () => ({ status: "429", body: { error: { code: "429", message: "Too many requests" } } }),
  });
  const pending = server.call("get_cost_breakdown", ARGS);
  for (let i = 0; i < 2; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(10000);
  }
  const result = await pending;
  assert.equal(calls.next.length, 3);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /throttled/);
});

test("get_cost_breakdown never falls back when a later page returns a column-style 400", async () => {
  const { server, calls } = pagedSetup(3, {
    next: async () => ({ status: "400", body: { error: { code: "BadRequest", message: "Invalid column CostUSD" } } }),
  });
  const result = await server.call("get_cost_breakdown", ARGS);
  assert.equal(result.isError, true);
  assert.equal(calls.usage.length, 1);
  assert.equal(calls.next.length, 1);
});

test("get_cost_breakdown only follows query links under the original scope", async () => {
  const links = [
    `https://management.azure.com/subscriptions/${SUB_A}/providers/Microsoft.Compute/virtualMachines/vm/powerOff?api-version=1`,
    `https://management.azure.com/subscriptions/${SUB_B}/providers/Microsoft.CostManagement/query?x=1`,
    `https://management.azure.com/subscriptions/${SUB_A}/resourceGroups/rg/providers/Microsoft.CostManagement/query?x=1`,
    `http://management.azure.com/subscriptions/${SUB_A}/providers/Microsoft.CostManagement/query?x=1`,
  ];
  for (const link of links) {
    const { manager, calls } = makeManager([cliOrg("acme", [SUB_A, SUB_B])], {
      usage: async () => ({ columns: [{ name: "PreTaxCost" }], rows: [[1]], nextLink: link }),
      next: async () => {
        throw new Error("must not be called");
      },
    });
    const server = makeFakeServer();
    registerSourceTools(server, manager);
    const out = parseText(await server.call("get_cost_breakdown", ARGS));
    assert.equal(calls.next.length, 0, link);
    assert.equal(out.truncated, true, link);
    assert.equal(out.truncationReason, "unfollowable-link", link);
  }
  const upper = `https://MANAGEMENT.azure.com/SUBSCRIPTIONS/${SUB_A}/PROVIDERS/MICROSOFT.COSTMANAGEMENT/QUERY?x=1`;
  const { manager, calls } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => ({ columns: [{ name: "PreTaxCost" }], rows: [[1]], nextLink: upper }),
    next: async () => ({ status: "200", body: { properties: { columns: [{ name: "PreTaxCost" }], rows: [[2]] } } }),
  });
  const server = makeFakeServer();
  registerSourceTools(server, manager);
  const out = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(calls.next.length, 1);
  assert.equal(out.rowCount, 2);
  assert.equal(out.truncated, false);
});

test("get_cost_breakdown distinguishes the page cap from an unfollowable link", async () => {
  const capped = parseText(await pagedSetup(1000).server.call("get_cost_breakdown", ARGS));
  assert.equal(capped.truncationReason, "page-cap");
  assert.match(capped.notes[0], /narrow the period/);
  const { manager } = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => ({ columns: [{ name: "PreTaxCost" }], rows: [[1]], nextLink: "https://evil.example.com/next" }),
    next: async () => ({}),
  });
  const server = makeFakeServer();
  registerSourceTools(server, manager);
  const blocked = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(blocked.truncated, true);
  assert.equal(blocked.truncationReason, "unfollowable-link");
  assert.doesNotMatch(blocked.notes[0], /narrow/i);
  assert.match(blocked.notes[0], /continuation link/);
  const complete = parseText(await pagedSetup(2).server.call("get_cost_breakdown", ARGS));
  assert.equal(complete.truncationReason, undefined);
});

test("get_cost_breakdown flags truncated when the nextLink cannot be followed", async () => {
  const foreign = makeManager([cliOrg("acme", [SUB_A])], {
    usage: async () => ({ columns: [{ name: "PreTaxCost" }], rows: [[1]], nextLink: "https://evil.example.com/next" }),
    next: async () => {
      throw new Error("must not be called");
    },
  });
  const server = makeFakeServer();
  registerSourceTools(server, foreign.manager);
  const out = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(foreign.calls.next.length, 0);
  assert.equal(out.truncated, true);
  assert.equal(out.pages, 1);
});

test("get_cost_breakdown surfaces a failing next page as a tool error", async () => {
  const { server } = pagedSetup(3, {
    next: async () => ({ status: "500", body: { error: { code: "Boom", message: "page failed" } } }),
  });
  const result = await server.call("get_cost_breakdown", ARGS);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /azure error 500/);
  assert.doesNotMatch(result.content[0].text, /page failed/);
});

test("get_cost_breakdown reports a single page as not truncated", async () => {
  const { server, calls } = setup(async () => costResult(["PreTaxCost"], [[1]]));
  const out = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(out.pages, 1);
  assert.equal(out.truncated, false);
  assert.equal(calls.usage.length, 1);
});

test("get_cost_breakdown flags truncated when the nextLink is not a valid url", async () => {
  const { server } = setup(async () => ({ columns: [{ name: "PreTaxCost" }], rows: [[1]], nextLink: "not a url" }));
  const out = parseText(await server.call("get_cost_breakdown", ARGS));
  assert.equal(out.truncated, true);
});
