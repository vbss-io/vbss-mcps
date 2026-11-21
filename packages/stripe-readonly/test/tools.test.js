import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "../src/server.js";
import { registerTools } from "../src/tools.js";
import {
  API_KEY,
  assertHealthShape,
  assertSnapshotShape,
  baseData,
  chargeObject,
  json,
  makeAccount,
  makeConfig,
  makeContext,
  makeFakeServer,
  makeFetch,
  makeRoute,
  NOW,
  parseText,
  stripeFail,
  txn,
} from "./helpers.js";

function setup(data = baseData(), { config = makeConfig(), route = makeRoute(data) } = {}) {
  const ctx = makeContext(route, { config });
  const server = makeFakeServer();
  registerTools(server, { config: ctx.config, clients: ctx.clients, now: () => NOW });
  return { server, ctx };
}

test("registers the documented tools", () => {
  const { server } = setup();
  assert.deepEqual([...server.tools.keys()].sort(), [
    "get_balance",
    "list_accounts",
    "list_balance_transactions",
    "list_payouts",
    "revenue_summary",
    "source_health",
    "source_snapshot",
    "subscriptions_summary",
  ]);
});

test("list_accounts returns only key, label, mode, country and default currency", async () => {
  const { server } = setup();
  const result = parseText(await server.call("list_accounts"));
  assert.deepEqual(result.accounts, [{ key: "vbss", label: "VBSS", mode: "test", country: "BR", defaultCurrency: "BRL" }]);
  const text = JSON.stringify(result);
  for (const secret of ["owner@example.test", "Private Business", "acct_1Private", API_KEY]) assert.equal(text.includes(secret), false);
});

test("list_accounts keeps going when the account lookup fails", async () => {
  const { server } = setup(baseData(), { route: () => stripeFail(403, `no access ${API_KEY}`) });
  const [account] = parseText(await server.call("list_accounts")).accounts;
  assert.equal(account.country, null);
  assert.equal(account.error, "permission denied");
  assert.ok(!account.error.includes(API_KEY));
});

test("get_balance returns available and pending per currency in major units", async () => {
  const { server } = setup();
  const [account] = parseText(await server.call("get_balance")).accounts;
  assert.equal(account.account, "vbss");
  assert.deepEqual(account.available, [{ currency: "BRL", amount: 1234.56 }, { currency: "JPY", amount: 5000 }]);
  assert.deepEqual(account.pending, [{ currency: "BRL", amount: 20.5 }]);
});

test("account argument selects one account, unknown accounts are refused, failures are per account", async () => {
  const other = makeAccount({ key: "second", label: "Second", apiKey: "rk_test_secondkey123456" });
  const config = makeConfig({ accounts: [makeAccount(), other] });
  const route = makeRoute(baseData());
  const { server } = setup(baseData(), { config, route: (call) => (call.headers.Authorization.includes("secondkey") ? stripeFail(500, "down") : route(call)) });
  const both = parseText(await server.call("get_balance")).accounts;
  assert.equal(both.length, 2);
  assert.equal(both[0].account, "vbss");
  assert.equal(both[1].error, "stripe error 500");
  const one = parseText(await server.call("get_balance", { account: "VBSS" }));
  assert.equal(one.accounts.length, 1);
  const refused = await server.call("get_balance", { account: "nope" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /not configured. Configured: vbss, second/);
});

test("revenue_summary groups by month, currency and app with refunds, disputes and fees", async () => {
  const { server } = setup();
  const result = parseText(await server.call("revenue_summary", { from: "2026-11-01", to: "2026-11-18", groupBy: "month" }));
  assert.equal(result.timeZone, "UTC");
  const [account] = result.accounts;
  const row = (currency, app) => account.rows.find((item) => item.currency === currency && item.app === app);
  assert.deepEqual(row("BRL", "indigo"), {
    period: "2026-11", currency: "BRL", app: "indigo", gross: 100, refunds: 30, disputes: 0, fees: 5, net: 65, project: "proj-img",
  });
  assert.equal(row("BRL", "sage").disputes, 50);
  assert.equal(row("BRL", "sage").fees, 18);
  assert.equal(row("JPY", "sage").gross, 3000);
  assert.equal(row("USD", "ridge-line").net, 19.12);
  assert.equal(row("BRL", "unattributed").project, "unattributed");
  assert.equal(row("BRL", "otherapp"), undefined);
  assert.equal(row("BRL", "unattributed").gross, 50);
  assert.ok(account.notes.some((note) => note.includes("outside STRIPE_APP_PROJECTS")));
  assert.deepEqual(account.payouts, [{ period: "2026-11", currency: "BRL", payouts: 80 }]);
  assert.ok(account.notes.some((note) => note.includes("transfer (1)")));
  const text = JSON.stringify(result);
  assert.ok(!text.includes("user-secret") && !text.includes("private@example.test"));
});

test("revenue_summary supports day grouping, truncation notes and invalid ranges", async () => {
  const data = baseData();
  data.transactions.reverse();
  const config = { ...makeConfig(), maxPages: 1 };
  const { server } = setup(data, { config, route: makeRoute(data, { pageSize: 3 }) });
  const result = parseText(await server.call("revenue_summary", { from: "2026-11-01", to: "2026-11-18", groupBy: "day" }));
  const [account] = result.accounts;
  assert.ok(account.rows.every((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.period)));
  assert.ok(account.notes.some((note) => note.includes("truncated after 3 items")));
  const bad = await server.call("revenue_summary", { from: "2026-11-18", to: "2026-11-01", groupBy: "month" });
  assert.equal(bad.isError, true);
});

test("revenue_summary reports a failing account as an error entry", async () => {
  const { server } = setup(baseData(), { route: () => stripeFail(403, "denied") });
  const [account] = parseText(await server.call("revenue_summary", { from: "2026-11-01", to: "2026-11-18", groupBy: "month" })).accounts;
  assert.equal(account.error, "permission denied");
});

test("list_balance_transactions returns sanitized rows with app and project, honoring type and limit", async () => {
  const { server, ctx } = setup();
  const result = parseText(await server.call("list_balance_transactions", { from: "2026-11-01", to: "2026-11-18", limit: 6 }));
  const [account] = result.accounts;
  assert.equal(account.count, 6);
  assert.equal(account.moreAvailable, true);
  const first = account.transactions[0];
  assert.deepEqual(Object.keys(first).sort(), [
    "amount", "app", "available_on", "created", "currency", "fee", "id", "net", "project", "reporting_category", "status", "type",
  ]);
  assert.equal(first.app, "indigo");
  assert.equal(first.project, "proj-img");
  assert.equal(account.transactions.find((item) => item.id === "txn_t4XXXXXX").app, "unattributed");
  assert.equal(account.transactions.find((item) => item.id === "txn_t5XXXXXX").amount, -30);
  const text = JSON.stringify(result);
  assert.ok(!text.includes("Private description") && !text.includes("cus_") && !text.includes("private@example.test"));
  const txnCall = ctx.calls.find((call) => call.path === "/v1/balance_transactions");
  assert.equal(txnCall.query.limit, "6");

  const filtered = parseText(await server.call("list_balance_transactions", { from: "2026-11-01", to: "2026-11-18", type: "refund", limit: 25 }));
  assert.equal(filtered.accounts[0].count, 1);
  assert.equal(filtered.accounts[0].transactions[0].app, "indigo");
  const failed = await server.call("list_balance_transactions", { from: "bad", to: "2026-11-18", limit: 5 });
  assert.equal(failed.isError, true);
});

test("list_payouts returns the sanitized payout fields", async () => {
  const { server } = setup();
  const [account] = parseText(await server.call("list_payouts", { from: "2026-11-01", to: "2026-11-18", limit: 50 })).accounts;
  assert.deepEqual(account.payouts, [{ id: "po_1XXXXXXX", amount: 80, currency: "BRL", arrival_date: "2026-11-12T00:00:00.000Z", status: "paid" }]);
  assert.equal(account.moreAvailable, false);
  const text = JSON.stringify(account);
  assert.ok(!text.includes("ba_privateX") && !text.includes("description"));
  assert.equal((await server.call("list_payouts", { from: "x", to: "y", limit: 5 })).isError, true);
});

test("subscriptions_summary counts by status, app and interval and computes mrr per currency per app", async () => {
  const { server } = setup();
  const [summary] = parseText(await server.call("subscriptions_summary")).accounts;
  assert.equal(summary.total, 7);
  assert.deepEqual(summary.byStatus, { active: 3, trialing: 1, canceled: 1, incomplete_expired: 1, past_due: 1 });
  const indigo = summary.byApp.find((item) => item.app === "indigo");
  assert.deepEqual(indigo, { app: "indigo", project: "proj-img", total: 3, pastDue: 0, byStatus: { active: 1, canceled: 1, incomplete_expired: 1 } });
  const month = summary.byInterval.find((item) => item.interval === "month");
  assert.equal(month.subscriptions, 4);
  assert.deepEqual(summary.byInterval.find((item) => item.interval === "week"), { interval: "week", intervalCount: 2, subscriptions: 1 });
  assert.deepEqual(summary.mrr.find((item) => item.currency === "BRL" && item.app === "indigo"), {
    currency: "BRL", app: "indigo", project: "proj-img", subscriptions: 1, mrr: 10, unknownSubscriptions: 0,
  });
  assert.deepEqual(summary.mrr.find((item) => item.app === "sage"), {
    currency: "BRL", app: "sage", project: "proj-sage", subscriptions: 2, mrr: null, unknownSubscriptions: 1,
  });
  assert.equal(summary.mrr.some((item) => item.currency === "USD"), false);
  assert.deepEqual(summary.mrrByCurrency, [{ currency: "BRL", mrr: null }]);
  assert.ok(summary.notes.includes("mrr unknown for 1 active subscription with tiered, metered, incomplete or no flat unit amount prices"));
  assert.equal(JSON.stringify(summary).includes("cus_"), false);
});

test("subscriptions_summary handles truncation, missing apps and failures", async () => {
  const data = baseData();
  data.subscriptions = data.subscriptions.map((item) => ({ ...item, metadata: {}, customer: "cus_unknownX" }));
  const config = { ...makeConfig(), maxPages: 1 };
  const { server } = setup(data, { config, route: makeRoute(data, { pageSize: 3 }) });
  const [summary] = parseText(await server.call("subscriptions_summary")).accounts;
  assert.equal(summary.truncated, true);
  assert.equal(summary.byApp.length, 1);
  assert.equal(summary.byApp[0].app, "unattributed");
  assert.ok(summary.notes.includes("subscription list truncated, totals are partial"));

  const failing = setup(baseData(), { route: () => stripeFail(403, "denied") });
  const [broken] = parseText(await failing.server.call("subscriptions_summary")).accounts;
  assert.equal(broken.error, "permission denied");
  const unknown = await failing.server.call("subscriptions_summary", { account: "zzz" });
  assert.equal(unknown.isError, true);
});

test("source_health and source_snapshot tools return contract documents", async () => {
  const { server } = setup();
  const health = parseText(await server.call("source_health"));
  assertHealthShape(health);
  assert.equal(health.ok, true);
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-08-01", to: "2026-11-18" }));
  assertSnapshotShape(snapshot);
  assert.ok(snapshot.series.length > 0);
  const bad = await server.call("source_snapshot", { from: "2026-11-18", to: "2026-11-01" });
  assert.equal(bad.isError, true);
});

test("source_health reports transport failures as problems with redaction", async () => {
  const { server } = setup(baseData(), { route: () => { throw new Error(`boom ${API_KEY}`); } });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.ok, false);
  assert.ok(!JSON.stringify(health).includes(API_KEY));
});

test("createServer builds one client per account and refuses secret keys", async () => {
  const { fetchImpl, calls } = makeFetch(() => json({}));
  const server = createServer({
    env: { STRIPE_ACCOUNTS: "vbss", STRIPE_VBSS_API_KEY: API_KEY, STRIPE_APP_PROJECTS: "indigo:proj-img" },
    fetchImpl,
    now: () => NOW,
  });
  assert.equal(typeof server.connect, "function");
  assert.equal(calls.length, 0);
  assert.throws(
    () => createServer({ env: { STRIPE_ACCOUNTS: "vbss", STRIPE_VBSS_API_KEY: "sk_live_abcdef123456" }, fetchImpl }),
    /secret key/
  );
});

test("subscriptions_summary reports a known mrr when every active price is flat", async () => {
  const data = baseData();
  data.subscriptions = data.subscriptions.filter((item) => item.id !== "sub_6XXXXXXX");
  const { server } = setup(data);
  const [summary] = parseText(await server.call("subscriptions_summary")).accounts;
  assert.deepEqual(summary.mrrByCurrency, [{ currency: "BRL", mrr: 30 }]);
  assert.equal(summary.notes.some((note) => note.includes("mrr unknown")), false);
});

test("tool outputs and errors never carry Stripe free text or customer ids", async () => {
  const data = baseData();
  const route = makeRoute(data);
  const { server } = setup(data, {
    route: (call) => (call.path === "/v1/customers/cus_3XXXXXXX" || call.path === "/v1/customers/cus_s2XXXXXX"
      ? stripeFail(404, "No such customer: 'cus_goneXXXX'", { code: "resource_missing" })
      : route(call)),
  });
  const outputs = [
    await server.call("revenue_summary", { from: "2026-11-01", to: "2026-11-18", groupBy: "month" }),
    await server.call("list_balance_transactions", { from: "2026-11-01", to: "2026-11-18", limit: 25 }),
    await server.call("subscriptions_summary"),
  ];
  for (const output of outputs) {
    const text = output.content[0].text;
    assert.equal(text.includes("cus_goneXXXX"), false);
    assert.equal(text.includes("No such customer"), false);
    assert.equal(/\bcus_/.test(text), false);
  }
  const [account] = parseText(outputs[0]).accounts;
  assert.ok(account.notes.includes("customer lookup failed (not found), app attribution fell back for 1 item"));
  const failing = setup(data, { route: () => stripeFail(500, "Something with cus_goneXXXX and rk_test_abc12345") });
  const refused = await failing.server.call("revenue_summary", { from: "2026-11-01", to: "2026-11-18", groupBy: "month" });
  const [entry] = parseText(refused).accounts;
  assert.equal(entry.error, "stripe error 500");
  const none = await failing.server.call("list_accounts");
  assert.equal(parseText(none).accounts[0].error, "stripe error 500");
});

test("subscriptions_summary counts past_due separately and documents that mrr is active only", async () => {
  const { server } = setup();
  const [summary] = parseText(await server.call("subscriptions_summary")).accounts;
  assert.equal(summary.pastDue, 1);
  assert.equal(summary.byApp.find((item) => item.app === "sage").pastDue, 1);
  assert.match(server.tools.get("subscriptions_summary").description, /MRR counts active \(paying\) subscriptions only/);
  assert.match(server.tools.get("subscriptions_summary").description, /trialing and past_due are not in MRR/);
});

test("records without a currency make the affected tool report a class instead of a partial result", async () => {
  const data = baseData();
  data.transactions.push(txn("txn_ncXXXXXX", "2026-11-16T10:00:00Z", "charge", 100, 5, null, chargeObject("ch_ncXXXXXX", { metadata: { appId: "sage" } })));
  data.subscriptions.push({ ...data.subscriptions[0], id: "sub_ncXXXXXX", currency: null, items: { data: [{ price: { unit_amount: 100, recurring: { interval: "month", interval_count: 1 } }, quantity: 1 }] } });
  const { server } = setup(data);
  const [revenue] = parseText(await server.call("revenue_summary", { from: "2026-11-01", to: "2026-11-18", groupBy: "month" })).accounts;
  assert.equal(revenue.error, "unrecognized response shape (balance_transactions)");
  assert.equal(revenue.rows, undefined);
  const [summary] = parseText(await server.call("subscriptions_summary")).accounts;
  assert.equal(summary.error, "unexpected response (subscriptions)");
  const listed = parseText(await server.call("list_balance_transactions", { from: "2026-11-01", to: "2026-11-18", limit: 100 })).accounts[0];
  assert.equal(listed.count, listed.transactions.length);
  assert.ok(listed.notes.includes("1 balance transaction with an unrecognized shape were left out"));
  assert.ok(listed.transactions.every((item) => /^[A-Z]{3}$/.test(item.currency)));
});
