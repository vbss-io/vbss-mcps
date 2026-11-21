import assert from "node:assert/strict";
import { createClient } from "../src/client.js";

export const API_KEY = "rk_test_FakeKeyForTestsOnly";
export const NOW = new Date("2026-11-18T12:00:00Z");
export const APP_PROJECTS = { indigo: "proj-img", "ridge-line": "proj-rt", sage: "proj-sage" };

export function seconds(iso) {
  return Math.floor(Date.parse(iso) / 1000);
}

export function json(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

export function stripeFail(status, message, { code = null, type = "invalid_request_error", headers = {} } = {}) {
  return json({ error: { message, type, ...(code ? { code } : {}) } }, { status, headers });
}

export function list(data, hasMore = false) {
  return json({ object: "list", data, has_more: hasMore, url: "/v1/test" });
}

export function txn(id, iso, reportingCategory, amount, fee, currency, source, extra = {}) {
  return {
    id,
    object: "balance_transaction",
    amount,
    fee,
    net: amount - fee,
    currency,
    created: seconds(iso),
    available_on: seconds(iso) + 172800,
    status: "available",
    type: reportingCategory === "payout" ? "payout" : reportingCategory === "dispute" ? "adjustment" : reportingCategory,
    reporting_category: reportingCategory,
    description: "Private description",
    source,
    fee_detailsX: [],
    ...extra,
  };
}

export function chargeObject(id, extra = {}) {
  return {
    id,
    object: "charge",
    amount: 1000,
    currency: "brl",
    metadata: {},
    payment_intent: null,
    invoice: null,
    customer: null,
    billing_details: { email: "private@example.test", name: "Private Name" },
    ...extra,
  };
}

export function price(unitAmount, interval, intervalCount = 1, currency = "brl", extra = {}) {
  return {
    id: "price_x",
    object: "price",
    currency,
    unit_amount: unitAmount,
    recurring: { interval, interval_count: intervalCount, usage_type: "licensed" },
    ...extra,
  };
}

export function subscription(id, status, createdIso, items, extra = {}) {
  return {
    id,
    object: "subscription",
    status,
    created: seconds(createdIso),
    currency: "brl",
    customer: "cus_unknownX",
    metadata: {},
    ended_at: null,
    canceled_at: null,
    items: { object: "list", data: items, has_more: false },
    ...extra,
  };
}

export function baseData() {
  return {
    balance: {
      object: "balance",
      livemode: false,
      available: [{ amount: 123456, currency: "brl" }, { amount: 5000, currency: "jpy" }],
      pending: [{ amount: 2050, currency: "brl" }],
    },
    account: { id: "acct_1Private", country: "BR", default_currency: "brl", business_profile: { name: "Private Business" }, email: "owner@example.test" },
    transactions: [
      txn("txn_t1XXXXXX", "2026-11-05T10:00:00Z", "charge", 10000, 500, "brl", chargeObject("ch_1XXXXXXX", { payment_intent: "pi_1XXXXXXX", customer: "cus_1XXXXXXX" })),
      txn("txn_t2XXXXXX", "2026-11-06T10:00:00Z", "charge", 5000, 300, "brl", chargeObject("ch_2XXXXXXX", { payment_intent: "pi_2XXXXXXX", customer: "cus_2XXXXXXX" })),
      txn("txn_t3XXXXXX", "2026-11-07T10:00:00Z", "charge", 2000, 88, "usd", chargeObject("ch_3XXXXXXX", { payment_intent: "pi_3XXXXXXX", customer: "cus_3XXXXXXX", currency: "usd" })),
      txn("txn_t4XXXXXX", "2026-11-08T10:00:00Z", "charge", 1000, 80, "brl", chargeObject("ch_4XXXXXXX", { payment_intent: "pi_4XXXXXXX", customer: "cus_4XXXXXXX" })),
      txn("txn_t5XXXXXX", "2026-11-09T10:00:00Z", "refund", -3000, 0, "brl", { id: "re_1XXXXXXX", object: "refund", charge: "ch_1XXXXXXX", payment_intent: "pi_1XXXXXXX" }),
      txn("txn_t6XXXXXX", "2026-11-10T10:00:00Z", "dispute", -5000, 1500, "brl", { id: "dp_1XXXXXXX", object: "dispute", charge: "ch_2XXXXXXX", payment_intent: "pi_2XXXXXXX" }),
      txn("txn_t7XXXXXX", "2026-11-11T10:00:00Z", "payout", -8000, 0, "brl", "po_1XXXXXXX"),
      txn("txn_t8XXXXXX", "2026-11-12T10:00:00Z", "fee", -200, 0, "brl", "fee_1XXXXXXX", { type: "stripe_fee" }),
      txn("txn_t9XXXXXX", "2026-11-13T10:00:00Z", "transfer", -100, 0, "brl", "tr_1XXXXXXX"),
      txn("txn_t10XXXXX", "2026-11-14T10:00:00Z", "charge", 3000, 108, "jpy", chargeObject("ch_5XXXXXXX", { metadata: { appId: "sage", userId: "user-secret" }, currency: "jpy" })),
      txn("txn_t11XXXXX", "2026-11-15T10:00:00Z", "charge", 4000, 200, "brl", chargeObject("ch_6XXXXXXX", { payment_intent: "pi_6XXXXXXX" })),
    ],
    charges: {
      ch_1XXXXXXX: chargeObject("ch_1XXXXXXX", { payment_intent: "pi_1XXXXXXX", customer: "cus_1XXXXXXX" }),
      ch_2XXXXXXX: chargeObject("ch_2XXXXXXX", { payment_intent: "pi_2XXXXXXX", customer: "cus_2XXXXXXX" }),
    },
    paymentIntents: {
      pi_1XXXXXXX: { id: "pi_1XXXXXXX", metadata: { appId: "indigo", userId: "user-secret" }, invoice: null, customer: "cus_1XXXXXXX" },
      pi_2XXXXXXX: { id: "pi_2XXXXXXX", metadata: {}, invoice: "in_2XXXXXXX", customer: "cus_2XXXXXXX" },
      pi_3XXXXXXX: { id: "pi_3XXXXXXX", metadata: {}, invoice: null, customer: "cus_3XXXXXXX" },
      pi_4XXXXXXX: { id: "pi_4XXXXXXX", metadata: {}, invoice: null, customer: "cus_4XXXXXXX" },
      pi_6XXXXXXX: { id: "pi_6XXXXXXX", metadata: { appId: "otherapp" }, invoice: null, customer: null },
    },
    invoicesById: {
      in_2XXXXXXX: { id: "in_2XXXXXXX", customer: "cus_2XXXXXXX", metadata: {}, subscription_details: { metadata: { appId: "sage", userId: "user-secret" } } },
    },
    customers: {
      cus_1XXXXXXX: { id: "cus_1XXXXXXX", email: "private@example.test", metadata: {} },
      cus_2XXXXXXX: { id: "cus_2XXXXXXX", metadata: {} },
      cus_3XXXXXXX: { id: "cus_3XXXXXXX", name: "Private Name", metadata: { appId: "ridge-line", userId: "user-secret" } },
      cus_4XXXXXXX: { id: "cus_4XXXXXXX", metadata: {} },
      cus_s2XXXXXX: { id: "cus_s2XXXXXX", metadata: { appId: "sage" } },
      cus_unknownX: { id: "cus_unknownX", deleted: true },
    },
    subscriptions: [
      subscription("sub_1XXXXXXX", "active", "2026-11-02T10:00:00Z", [{ price: price(1000, "month"), quantity: 1 }], { metadata: { appId: "indigo" } }),
      subscription("sub_2XXXXXXX", "active", "2026-10-10T10:00:00Z", [{ price: price(12000, "year"), quantity: 2 }], { customer: "cus_s2XXXXXX" }),
      subscription("sub_3XXXXXXX", "trialing", "2026-11-10T10:00:00Z", [{ price: price(100, "week", 2, "usd"), quantity: 3 }], { currency: "usd", metadata: { appId: "ridge-line" } }),
      subscription("sub_4XXXXXXX", "canceled", "2026-08-01T10:00:00Z", [{ price: price(1000, "month"), quantity: 1 }], { metadata: { appId: "indigo" }, ended_at: seconds("2026-11-07T10:00:00Z"), canceled_at: seconds("2026-11-01T10:00:00Z") }),
      subscription("sub_5XXXXXXX", "incomplete_expired", "2026-11-03T10:00:00Z", [{ price: price(1000, "month"), quantity: 1 }], { metadata: { appId: "indigo" } }),
      subscription("sub_6XXXXXXX", "active", "2026-09-03T10:00:00Z", [{ price: price(null, "month", 1, "brl", { billing_scheme: "tiered" }), quantity: 1 }], { metadata: { appId: "sage" } }),
      subscription("sub_7XXXXXXX", "past_due", "2026-07-03T10:00:00Z", [{ price: price(500, "day", 1), quantity: 1 }], { metadata: { appId: "sage" } }),
    ],
    invoices: [
      { id: "in_aXXXXXXX", status: "open", attempt_count: 2, created: seconds("2026-11-06T10:00:00Z"), currency: "brl", customer: "cus_1XXXXXXX", subscription_details: { metadata: { appId: "indigo" } } },
      { id: "in_bXXXXXXX", status: "paid", attempt_count: 1, created: seconds("2026-11-06T11:00:00Z"), currency: "brl", customer: "cus_1XXXXXXX", metadata: {} },
      { id: "in_cXXXXXXX", status: "uncollectible", attempt_count: 4, created: seconds("2026-10-06T11:00:00Z"), currency: "brl", customer: "cus_1XXXXXXX", parent: { subscription_details: { metadata: { appId: "sage" } } } },
      { id: "in_dXXXXXXX", status: "open", attempt_count: 0, created: seconds("2026-11-07T11:00:00Z"), currency: "brl", customer: "cus_1XXXXXXX" },
      { id: "in_eXXXXXXX", status: "open", attempt_count: 1, created: seconds("2026-11-08T11:00:00Z"), currency: "brl", customer: "cus_3XXXXXXX" },
    ],
    payouts: [
      { id: "po_1XXXXXXX", amount: 8000, currency: "brl", arrival_date: seconds("2026-11-12T00:00:00Z"), status: "paid", destination: "ba_privateX", description: "private" },
    ],
  };
}

function pageOf(items, query, size = 100) {
  const start = query.starting_after ? items.findIndex((item) => item.id === query.starting_after) + 1 : 0;
  const limit = Math.min(Number(query.limit ?? size), size);
  const data = items.slice(start, start + limit);
  return list(data, start + data.length < items.length);
}

export function makeRoute(data, { pageSize = 100, fail = {} } = {}) {
  return (call) => {
    const { path, query } = call;
    if (fail[path]) return fail[path](call);
    const lookup = (collection, prefix) => {
      const id = decodeURIComponent(path.slice(prefix.length));
      return collection[id] ? json(collection[id]) : stripeFail(404, `No such object: ${id}`, { code: "resource_missing" });
    };
    if (path === "/v1/balance") return json(data.balance);
    if (path === "/v1/account") return json(data.account);
    if (path === "/v1/balance_transactions") {
      const filtered = query.type ? data.transactions.filter((item) => item.type === query.type) : data.transactions;
      return pageOf(filtered, query, pageSize);
    }
    if (path === "/v1/charges") return list([chargeObject("ch_probeXXX")]);
    if (path.startsWith("/v1/charges/")) return lookup(data.charges, "/v1/charges/");
    if (path === "/v1/refunds") return list([]);
    if (path === "/v1/disputes") return list([]);
    if (path === "/v1/payment_intents") return list([]);
    if (path.startsWith("/v1/payment_intents/")) return lookup(data.paymentIntents, "/v1/payment_intents/");
    if (path === "/v1/invoices") return pageOf(data.invoices, query, pageSize);
    if (path.startsWith("/v1/invoices/")) return lookup(data.invoicesById, "/v1/invoices/");
    if (path === "/v1/subscriptions") return pageOf(data.subscriptions, query, pageSize);
    if (path === "/v1/customers") return list([]);
    if (path.startsWith("/v1/customers/")) return lookup(data.customers, "/v1/customers/");
    if (path === "/v1/payouts") return pageOf(data.payouts, query, pageSize);
    throw new Error(`unexpected ${call.method} ${path}`);
  };
}

export function makeFetch(route) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const call = {
      url: parsed,
      path: parsed.pathname,
      method: init.method,
      headers: init.headers,
      query: Object.fromEntries(parsed.searchParams),
      params: parsed.searchParams,
    };
    calls.push(call);
    return route(call, calls.length);
  };
  return { fetchImpl, calls };
}

export function makeAccount(overrides = {}) {
  return { key: "vbss", label: "VBSS", apiKey: API_KEY, mode: "test", project: null, ...overrides };
}

export function makeConfig({ accounts = [makeAccount()], appProjects = APP_PROJECTS, timeZone = "UTC", apiVersion = "2025-02-24.acacia" } = {}) {
  return { accounts, appProjects, timeZone, apiVersion };
}

export function makeContext(route, { config = makeConfig() } = {}) {
  const { fetchImpl, calls } = makeFetch(route);
  const delays = [];
  const sleep = async (ms) => {
    delays.push(ms);
  };
  const clients = {};
  for (const account of config.accounts) {
    clients[account.key] = createClient({ apiKey: account.apiKey, apiVersion: config.apiVersion, fetchImpl, sleep });
  }
  return { config, clients, client: clients[config.accounts[0].key], calls, delays };
}

export function makeFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, schema, handler) {
      tools.set(name, { description, schema, handler });
    },
    async call(name, args = {}) {
      return tools.get(name).handler(args);
    },
  };
}

export function parseText(result) {
  return JSON.parse(result.content[0].text);
}

function assertIso(value) {
  assert.equal(typeof value, "string");
  assert.ok(!Number.isNaN(Date.parse(value)), `not an ISO date: ${value}`);
}

export function assertHealthShape(health) {
  assert.equal(health.contractVersion, 1);
  assert.equal(typeof health.ok, "boolean");
  assertIso(health.checkedAt);
  assert.ok(["valid", "expiring", "expired", "unknown"].includes(health.credential.state));
  assert.ok(health.credential.expiresAt === null || typeof health.credential.expiresAt === "string");
  assert.ok(health.latestDataAt === null || typeof health.latestDataAt === "string");
  for (const value of Object.values(health.details)) {
    assert.ok(["string", "number", "boolean"].includes(typeof value) || value === null);
  }
  assert.ok(Array.isArray(health.problems));
  for (const problem of health.problems) assert.equal(typeof problem, "string");
}

export function assertSnapshotShape(snapshot) {
  assert.equal(snapshot.contractVersion, 1);
  assert.match(snapshot.revision, /^[0-9a-f]{64}$/);
  assertIso(snapshot.generatedAt);
  assert.ok(Array.isArray(snapshot.notes));
  for (const series of snapshot.series) {
    assert.equal(typeof series.metric, "string");
    assert.equal(typeof series.unit, "string");
    assert.match(series.dimensions.project, /^[A-Za-z0-9_.-]+$/);
    for (const value of Object.values(series.dimensions)) assert.equal(typeof value, "string");
    assert.ok(series.points.length > 0);
    for (const point of series.points) {
      assert.match(point.from, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(point.to, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(point.value === null || typeof point.value === "number");
      assert.ok(["complete", "partial", "unknown"].includes(point.completeness));
      if (point.value === null) assert.equal(point.completeness, "unknown");
    }
  }
}
