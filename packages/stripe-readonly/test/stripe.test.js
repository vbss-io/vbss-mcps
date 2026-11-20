import assert from "node:assert/strict";
import test from "node:test";
import {
  appIdOf,
  createResolver,
  fetchAccountInfo,
  fetchAll,
  fetchBalance,
  fetchBalanceTransactions,
  fetchInvoices,
  fetchPayouts,
  fetchSubscriptions,
  publicPayout,
  publicTransaction,
} from "../src/stripe.js";
import { baseData, chargeObject, json, list, makeContext, makeRoute, seconds, stripeFail, txn } from "./helpers.js";

test("fetchAll follows has_more with starting_after and respects the page limit", async () => {
  const data = baseData();
  const { client, calls } = makeContext(makeRoute(data, { pageSize: 4 }));
  const result = await fetchAll(client, "/v1/balance_transactions", {});
  assert.equal(result.items.length, data.transactions.length);
  assert.equal(result.truncated, false);
  assert.equal(result.pages, 3);
  assert.equal(calls[0].params.has("starting_after"), false);
  assert.equal(calls[1].params.get("starting_after"), data.transactions[3].id);
  assert.equal(calls[2].params.get("starting_after"), data.transactions[7].id);
  assert.deepEqual(result.items.map((item) => item.id), data.transactions.map((item) => item.id));
});

test("fetchAll marks truncation by max pages, by limit and by a stuck cursor", async () => {
  const data = baseData();
  const byPages = makeContext(makeRoute(data, { pageSize: 3 }));
  const limited = await fetchAll(byPages.client, "/v1/balance_transactions", {}, { maxPages: 2 });
  assert.equal(limited.truncated, true);
  assert.equal(limited.items.length, 6);

  const byLimit = makeContext(makeRoute(data));
  const single = await fetchAll(byLimit.client, "/v1/balance_transactions", {}, { limit: 2 });
  assert.equal(single.truncated, true);
  assert.equal(single.items.length, 2);
  assert.equal(byLimit.calls[0].query.limit, "2");

  const stuck = makeContext(() => list([{ id: "same" }], true));
  const result = await fetchAll(stuck.client, "/v1/payouts", {});
  assert.equal(result.truncated, true);
  assert.equal(result.pages, 2);

  const noId = makeContext(() => list([{}], true));
  assert.equal((await fetchAll(noId.client, "/v1/payouts", {})).truncated, true);
  const missing = makeContext(() => json({ object: "list" }));
  assert.deepEqual((await fetchAll(missing.client, "/v1/payouts", {})).items, []);
});

test("listing helpers send created filters, expand and status", async () => {
  const data = baseData();
  const { client, calls } = makeContext(makeRoute(data));
  await fetchBalanceTransactions(client, { fromSeconds: 10, untilSeconds: 20, type: "charge" });
  await fetchPayouts(client, { fromSeconds: 10, untilSeconds: 20 });
  await fetchSubscriptions(client);
  await fetchInvoices(client, { fromSeconds: 10, untilSeconds: 20 });
  const [transactions, payouts, subscriptions, invoices] = calls;
  assert.equal(transactions.params.get("created[gte]"), "10");
  assert.equal(transactions.params.get("created[lt]"), "20");
  assert.equal(transactions.params.get("type"), "charge");
  assert.deepEqual(transactions.params.getAll("expand[]"), ["data.source"]);
  assert.equal(payouts.params.get("created[gte]"), "10");
  assert.equal(subscriptions.params.get("status"), "all");
  assert.equal(invoices.params.get("created[lt]"), "20");
});

test("fetchBalance and fetchAccountInfo normalize units and expose only safe fields", async () => {
  const data = baseData();
  const { client } = makeContext(makeRoute(data));
  const balance = await fetchBalance(client);
  assert.deepEqual(balance.available, [{ currency: "BRL", amount: 1234.56 }, { currency: "JPY", amount: 5000 }]);
  assert.deepEqual(balance.pending, [{ currency: "BRL", amount: 20.5 }]);
  assert.equal(balance.livemode, false);
  const empty = makeContext(() => json({ object: "balance" }));
  assert.deepEqual(await fetchBalance(empty.client), { livemode: false, available: [], pending: [] });
  const info = await fetchAccountInfo(client);
  assert.deepEqual(info, { country: "BR", defaultCurrency: "BRL" });
  const bare = makeContext(() => json({}));
  assert.deepEqual(await fetchAccountInfo(bare.client), { country: null, defaultCurrency: null });
});

test("appIdOf reads only metadata.appId and validates it", () => {
  assert.equal(appIdOf({ appId: "indigo", userId: "secret", email: "x@y.z" }), "indigo");
  assert.equal(appIdOf({ appId: " sage " }), "sage");
  assert.equal(appIdOf({ appId: "bad value!" }), null);
  assert.equal(appIdOf({ appId: 12 }), null);
  assert.equal(appIdOf({ userId: "secret" }), null);
  assert.equal(appIdOf(null), null);
  assert.equal(appIdOf(undefined), null);
  const reads = [];
  const spy = new Proxy({ appId: "indigo" }, { get(target, property) { reads.push(property); return target[property]; } });
  appIdOf(spy);
  assert.deepEqual(reads, ["appId"]);
});

test("attribution chain: charge -> payment intent -> invoice -> customer, with caching", async () => {
  const data = baseData();
  const { client, calls } = makeContext(makeRoute(data));
  const resolver = createResolver(client);
  const byId = Object.fromEntries(data.transactions.map((item) => [item.id, item]));
  assert.equal(await resolver.appOfTransaction(byId.txn_t1), "indigo");
  assert.equal(await resolver.appOfTransaction(byId.txn_t2), "sage");
  assert.equal(await resolver.appOfTransaction(byId.txn_t3), "ridge-line");
  assert.equal(await resolver.appOfTransaction(byId.txn_t4), null);
  assert.equal(await resolver.appOfTransaction(byId.txn_t10), "sage");
  assert.equal(await resolver.appOfTransaction(byId.txn_t11), "otherapp");
  assert.equal(await resolver.appOfTransaction(byId.txn_t7), null);
  assert.equal(await resolver.appOfTransaction(byId.txn_t8), null);
  assert.equal(await resolver.appOfTransaction(byId.txn_t9), null);
  const paths = calls.map((call) => call.path);
  assert.equal(paths.filter((path) => path === "/v1/payment_intents/pi_1").length, 1);
  assert.ok(paths.includes("/v1/invoices/in_2"));
  assert.ok(paths.includes("/v1/customers/cus_3"));
  assert.ok(!paths.some((path) => path.includes("ch_5")));
});

test("refunds and disputes inherit the app of their original charge", async () => {
  const data = baseData();
  const { client, calls } = makeContext(makeRoute(data));
  const resolver = createResolver(client);
  const byId = Object.fromEntries(data.transactions.map((item) => [item.id, item]));
  assert.equal(await resolver.appOfTransaction(byId.txn_t5), "indigo");
  assert.equal(await resolver.appOfTransaction(byId.txn_t6), "sage");
  const paths = calls.map((call) => call.path);
  assert.ok(paths.includes("/v1/charges/ch_1"));
  assert.ok(paths.includes("/v1/charges/ch_2"));
  const before = calls.length;
  assert.equal(await resolver.appOfTransaction(byId.txn_t5), "indigo");
  assert.equal(calls.length, before);
});

test("refunds without a readable charge fall back to the payment intent", async () => {
  const data = baseData();
  const route = makeRoute(data);
  const { client } = makeContext((call) => (call.path === "/v1/charges/ch_1" ? stripeFail(403, "no permission", { code: "forbidden" }) : route(call)));
  const resolver = createResolver(client);
  const refund = txn("txn_r", "2026-11-09T10:00:00Z", "refund", -100, 0, "brl", { id: "re_9", object: "refund", charge: "ch_1", payment_intent: "pi_1" });
  assert.equal(await resolver.appOfTransaction(refund), "indigo");
  assert.ok(resolver.warnings().some((warning) => warning === "charge lookup failed (permission denied (Charges and Refunds)), app attribution fell back for 1 item"));
  const orphan = txn("txn_o", "2026-11-09T10:00:00Z", "refund", -100, 0, "brl", { id: "re_10", object: "refund", charge: null, payment_intent: null });
  assert.equal(await resolver.appOfTransaction(orphan), null);
});

test("unexpanded string sources are looked up by id prefix", async () => {
  const data = baseData();
  data.refunds = { re_77: { id: "re_77", object: "refund", charge: "ch_1" } };
  data.disputes = { du_77: { id: "du_77", object: "dispute", charge: chargeObject("ch_2", { payment_intent: "pi_2", customer: "cus_2" }) } };
  const base = makeRoute(data);
  const { client, calls } = makeContext((call) => {
    if (call.path.startsWith("/v1/refunds/")) return json(data.refunds[call.path.split("/")[3]]);
    if (call.path.startsWith("/v1/disputes/")) return json(data.disputes[call.path.split("/")[3]]);
    return base(call);
  });
  const resolver = createResolver(client);
  assert.equal(await resolver.appOfTransaction(txn("a", "2026-11-09T10:00:00Z", "charge", 1, 0, "brl", "ch_1")), "indigo");
  assert.equal(await resolver.appOfTransaction(txn("b", "2026-11-09T10:00:00Z", "refund", -1, 0, "brl", "re_77")), "indigo");
  assert.equal(await resolver.appOfTransaction(txn("c", "2026-11-09T10:00:00Z", "dispute", -1, 0, "brl", "du_77")), "sage");
  assert.equal(await resolver.appOfTransaction(txn("d", "2026-11-09T10:00:00Z", "refund", -1, 0, "brl", "pyr_1")), null);
  assert.equal(await resolver.appOfTransaction(txn("e", "2026-11-09T10:00:00Z", "dispute", -1, 0, "brl", "dp_9")), null);
  assert.equal(await resolver.appOfTransaction(txn("f", "2026-11-09T10:00:00Z", "charge", 1, 0, "brl", "py_5")), null);
  assert.equal(await resolver.appOfTransaction(txn("g", "2026-11-09T10:00:00Z", "charge", 1, 0, "brl", "xx_5")), null);
  assert.equal(await resolver.appOfTransaction(txn("h", "2026-11-09T10:00:00Z", "charge", 1, 0, "brl", null)), null);
  assert.equal(calls.filter((call) => call.path === "/v1/refunds/re_77").length, 1);
});

test("lookup failures degrade to unattributed with warnings, auth errors propagate", async () => {
  const data = baseData();
  const route = makeRoute(data);
  const failing = makeContext((call) => (call.path.startsWith("/v1/payment_intents/") ? stripeFail(500, "boom rk_test_leak12345") : route(call)));
  const resolver = createResolver(failing.client);
  const charge = txn("a", "2026-11-09T10:00:00Z", "charge", 1, 0, "brl", chargeObject("ch_x", { payment_intent: "pi_1" }));
  assert.equal(await resolver.appOfTransaction(charge), null);
  assert.ok(resolver.warnings().some((warning) => warning === "paymentIntent lookup failed (stripe error 500), app attribution fell back for 1 item"));
  const denied = makeContext((call) => (call.path.startsWith("/v1/customers/") ? stripeFail(403, "denied") : route(call)));
  const denyResolver = createResolver(denied.client);
  const viaCustomer = txn("b", "2026-11-09T10:00:00Z", "charge", 1, 0, "brl", chargeObject("ch_y", { customer: "cus_3" }));
  assert.equal(await denyResolver.appOfTransaction(viaCustomer), null);
  assert.deepEqual(denyResolver.warnings(), ["customer lookup failed (permission denied (Customers)), app attribution fell back for 1 item"]);
  const rejected = makeContext(() => stripeFail(401, "Invalid API Key provided"));
  const rejectResolver = createResolver(rejected.client);
  await assert.rejects(rejectResolver.appOfTransaction(charge), /HTTP 401/);
});

test("invoice and subscription attribution use metadata, subscription details and customer", async () => {
  const data = baseData();
  const { client } = makeContext(makeRoute(data));
  const resolver = createResolver(client);
  assert.equal(await resolver.appOfInvoice(data.invoices[0]), "indigo");
  assert.equal(await resolver.appOfInvoice(data.invoices[2]), "sage");
  assert.equal(await resolver.appOfInvoice({ id: "in_m", metadata: { appId: "ridge-line" } }), "ridge-line");
  assert.equal(await resolver.appOfInvoice(data.invoices[4]), "ridge-line");
  assert.equal(await resolver.appOfInvoice({ id: "in_n", customer: "cus_unknown" }), null);
  assert.equal(await resolver.appOfSubscription(data.subscriptions[0]), "indigo");
  assert.equal(await resolver.appOfSubscription(data.subscriptions[1]), "sage");
});

test("public shapes expose only sanitized fields", () => {
  const raw = txn("txn_x", "2026-11-05T10:00:00Z", "charge", 10000, 500, "brl", chargeObject("ch_1"));
  const sanitized = publicTransaction(raw, "indigo", "proj-img");
  assert.deepEqual(Object.keys(sanitized).sort(), [
    "amount", "app", "available_on", "created", "currency", "fee", "id", "net", "project", "reporting_category", "status", "type",
  ]);
  assert.equal(sanitized.amount, 100);
  assert.equal(sanitized.fee, 5);
  assert.equal(sanitized.net, 95);
  assert.equal(sanitized.currency, "BRL");
  assert.equal(sanitized.created, "2026-11-05T10:00:00.000Z");
  assert.ok(!JSON.stringify(sanitized).includes("Private"));
  const payout = publicPayout({ id: "po_1", amount: 8000, currency: "brl", arrival_date: seconds("2026-11-12T00:00:00Z"), status: "paid", destination: "ba_private", description: "private" });
  assert.deepEqual(payout, { id: "po_1", amount: 80, currency: "BRL", arrival_date: "2026-11-12T00:00:00.000Z", status: "paid" });
  const bare = publicTransaction({}, null, "unattributed");
  assert.equal(bare.id, null);
  assert.equal(bare.amount, 0);
  assert.equal(publicPayout({}).amount, 0);
});
