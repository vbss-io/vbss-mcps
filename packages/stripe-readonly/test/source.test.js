import assert from "node:assert/strict";
import test from "node:test";
import { collectSourceHealth, collectSourceSnapshot, PROBES } from "../src/source.js";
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
  makeRoute,
  NOW,
  seconds,
  stripeFail,
  txn,
} from "./helpers.js";

const RANGE = { from: "2026-08-01", to: "2026-11-18" };

function find(snapshot, metric, project, currency, account = "vbss") {
  return snapshot.series.find(
    (series) =>
      series.metric === metric &&
      series.dimensions.project === project &&
      series.dimensions.currency === currency &&
      series.dimensions.account === account
  );
}

function valueOf(series, month) {
  return series.points.find((point) => point.from.slice(0, 7) === month);
}

test("health is ok when every resource is readable and reports the latest transaction", async () => {
  const data = baseData();
  const ctx = makeContext(makeRoute(data));
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.deepEqual(health.problems, []);
  assert.deepEqual(health.credential, { state: "valid", expiresAt: null });
  assert.equal(health.latestDataAt, new Date(data.transactions[0].created * 1000).toISOString());
  assert.equal(health.details["account.vbss.key.restricted"], true);
  assert.equal(health.details["account.vbss.key.mode"], "test");
  for (const probe of PROBES) assert.equal(health.details[`account.vbss.${probe.resource}.readable`], true);
  assert.equal(ctx.calls.filter((call) => call.method !== "GET").length, 0);
  assert.equal(JSON.stringify(health).includes(API_KEY), false);
});

test("health names the missing permission for every unreadable resource", async () => {
  const data = baseData();
  const route = makeRoute(data);
  const denied = new Set(["/v1/invoices", "/v1/customers", "/v1/disputes"]);
  const message = `The provided key '${API_KEY}' does not have the required permissions for this endpoint on account 'acct_1Private'. Having the 'rak_invoice_read' permission would allow this request to succeed.`;
  const ctx = makeContext((call) => (denied.has(call.path) ? stripeFail(403, message) : route(call)));
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "valid");
  assert.ok(health.problems.includes('vbss: invoices not readable, missing Read permission "Invoices"'));
  assert.ok(health.problems.includes('vbss: customers not readable, missing Read permission "Customers"'));
  assert.ok(health.problems.includes('vbss: disputes not readable, missing Read permission "Disputes"'));
  assert.equal(health.details["account.vbss.invoices.readable"], false);
  assert.equal(health.details["account.vbss.charges.readable"], true);
  assert.ok(!JSON.stringify(health).includes(API_KEY));
  assert.ok(!JSON.stringify(health).includes("acct_1Private"));
});

test("health reports other failures and an expired key", async () => {
  const data = baseData();
  const route = makeRoute(data);
  const broken = makeContext((call) => (call.path === "/v1/payouts" ? stripeFail(500, "kaput") : route(call)));
  const health = await collectSourceHealth(broken, NOW);
  assert.ok(health.problems.some((problem) => problem.startsWith("vbss: payouts query failed: HTTP 500")));
  assert.equal(health.ok, false);

  const expired = makeContext(() => stripeFail(401, "Expired API Key provided: rk_test_abc", { code: "api_key_expired" }));
  const expiredHealth = await collectSourceHealth(expired, NOW);
  assertHealthShape(expiredHealth);
  assert.equal(expiredHealth.credential.state, "expired");
  assert.deepEqual(expiredHealth.problems, ["vbss: API key expired"]);
  assert.equal(expired.calls.length, 1);

  const revoked = makeContext(() => stripeFail(401, "Invalid API Key provided: rk_test_****"));
  const revokedHealth = await collectSourceHealth(revoked, NOW);
  assert.equal(revokedHealth.credential.state, "expired");
  assert.match(revokedHealth.problems[0], /API key rejected/);
  assert.ok(!JSON.stringify(revokedHealth).includes("rk_test_"));
});

test("health aggregates several accounts with the worst credential", async () => {
  const other = makeAccount({ key: "second", label: "Second", apiKey: "rk_test_secondkey123456" });
  const config = makeConfig({ accounts: [makeAccount(), other] });
  const route = makeRoute(baseData());
  const ctx = makeContext((call) => (call.headers.Authorization.includes("secondkey") ? stripeFail(401, "bad", { code: "api_key_expired" }) : route(call)), { config });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.credential.state, "expired");
  assert.equal(health.details.accountCount, 2);
  assert.equal(health.details["account.vbss.balance.readable"], true);
  assert.equal(health.details["account.second.balance.readable"], false);
  assert.ok(health.latestDataAt !== null);
});

test("snapshot attributes money to projects and keeps units in major currency amounts", async () => {
  const ctx = makeContext(makeRoute(baseData()));
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(snapshot.contractVersion, 1);
  assert.deepEqual(snapshot.period, { from: "2026-08-01T00:00:00.000Z", to: "2026-11-18T23:59:59.000Z" });
  assert.equal(snapshot.rawRef, null);
  assert.equal("range" in snapshot, false);
  assert.equal(snapshot.generatedAt, NOW.toISOString());

  const img = (metric) => valueOf(find(snapshot, metric, "proj-img", "BRL"), "2026-11");
  assert.equal(img("gross").value, 100);
  assert.equal(img("refunds").value, 30);
  assert.equal(img("disputes").value, 0);
  assert.equal(img("fees").value, 5);
  assert.equal(img("net").value, 65);
  assert.equal(img("gross").completeness, "partial");
  assert.equal(valueOf(find(snapshot, "gross", "proj-img", "BRL"), "2026-10").completeness, "complete");
  assert.equal(valueOf(find(snapshot, "gross", "proj-img", "BRL"), "2026-10").value, 0);
  assert.equal(find(snapshot, "gross", "proj-img", "BRL").unit, "BRL");

  const sage = (metric) => valueOf(find(snapshot, metric, "proj-sage", "BRL"), "2026-11").value;
  assert.equal(sage("gross"), 50);
  assert.equal(sage("disputes"), 50);
  assert.equal(sage("fees"), 18);
  assert.equal(sage("net"), -18);

  assert.equal(valueOf(find(snapshot, "gross", "proj-sage", "JPY"), "2026-11").value, 3000);
  assert.equal(valueOf(find(snapshot, "fees", "proj-sage", "JPY"), "2026-11").value, 108);
  assert.equal(valueOf(find(snapshot, "net", "proj-sage", "JPY"), "2026-11").value, 2892);
  assert.equal(valueOf(find(snapshot, "gross", "proj-rt", "USD"), "2026-11").value, 20);
  assert.equal(valueOf(find(snapshot, "fees", "proj-rt", "USD"), "2026-11").value, 0.88);
  assert.equal(valueOf(find(snapshot, "net", "proj-rt", "USD"), "2026-11").value, 19.12);
});

test("unattributed money is emitted under the unattributed project, never dropped or mixed across currencies", async () => {
  const ctx = makeContext(makeRoute(baseData()));
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(valueOf(find(snapshot, "gross", "unattributed", "BRL"), "2026-11").value, 50);
  assert.equal(valueOf(find(snapshot, "fees", "unattributed", "BRL"), "2026-11").value, 4.8);
  assert.equal(valueOf(find(snapshot, "net", "unattributed", "BRL"), "2026-11").value, 45.2);
  assert.equal(find(snapshot, "gross", "unattributed", "USD"), undefined);
  assert.ok(snapshot.notes.some((note) => note.includes("without a STRIPE_APP_PROJECTS mapping") && note.includes("otherapp")));
  assert.ok(snapshot.notes.some((note) => note.includes("other categories") && note.includes("transfer (1)")));
  for (const series of snapshot.series) {
    assert.equal(series.dimensions.currency, series.unit === "subscriptions" || series.unit === "payments" ? series.dimensions.currency : series.unit);
  }
});

test("unattributed money goes to the account default project when configured", async () => {
  const config = makeConfig({ accounts: [makeAccount({ project: "proj-default" })] });
  const snapshot = await collectSourceSnapshot(makeContext(makeRoute(baseData()), { config }), RANGE, NOW);
  assert.equal(valueOf(find(snapshot, "gross", "proj-default", "BRL"), "2026-11").value, 50);
  assert.equal(find(snapshot, "gross", "unattributed", "BRL"), undefined);
  const payouts = find(snapshot, "payouts", "proj-default", "BRL");
  assert.equal(valueOf(payouts, "2026-11").value, 80);
});

test("payouts are account level per currency", async () => {
  const snapshot = await collectSourceSnapshot(makeContext(makeRoute(baseData())), RANGE, NOW);
  assert.equal(valueOf(find(snapshot, "payouts", "unattributed", "BRL"), "2026-11").value, 80);
  assert.equal(valueOf(find(snapshot, "payouts", "unattributed", "USD"), "2026-11").value, 0);
  assert.equal(find(snapshot, "payouts", "proj-img", "BRL"), undefined);
});

test("subscription metrics: new, canceled, failed payments, active and mrr", async () => {
  const snapshot = await collectSourceSnapshot(makeContext(makeRoute(baseData())), RANGE, NOW);
  const img = (metric, month) => valueOf(find(snapshot, metric, "proj-img", "BRL"), month).value;
  assert.equal(img("subscriptions_new", "2026-08"), 1);
  assert.equal(img("subscriptions_new", "2026-11"), 1);
  assert.equal(img("subscriptions_canceled", "2026-11"), 1);
  assert.equal(img("subscriptions_canceled", "2026-10"), 0);
  assert.equal(img("payments_failed", "2026-11"), 1);
  assert.equal(find(snapshot, "subscriptions_new", "proj-img", "BRL").unit, "subscriptions");
  assert.equal(find(snapshot, "payments_failed", "proj-img", "BRL").unit, "payments");

  const sage = (metric, month) => valueOf(find(snapshot, metric, "proj-sage", "BRL"), month).value;
  assert.equal(sage("subscriptions_new", "2026-10"), 1);
  assert.equal(sage("subscriptions_new", "2026-09"), 1);
  assert.equal(sage("payments_failed", "2026-10"), 1);
  assert.equal(valueOf(find(snapshot, "payments_failed", "proj-rt", "BRL"), "2026-11").value, 1);

  const activeImg = find(snapshot, "subscriptions_active", "proj-img", "BRL");
  assert.deepEqual(activeImg.points, [{ from: "2026-11-18", to: "2026-11-18", value: 1, completeness: "partial" }]);
  assert.equal(find(snapshot, "mrr", "proj-img", "BRL").points[0].value, 10);
  assert.equal(find(snapshot, "mrr", "proj-img", "BRL").unit, "BRL");
  assert.equal(find(snapshot, "subscriptions_active", "proj-sage", "BRL").points[0].value, 2);
  assert.equal(find(snapshot, "mrr", "proj-sage", "BRL").points[0].value, 20);
  assert.equal(find(snapshot, "subscriptions_active", "proj-rt", "USD").points[0].value, 1);
  assert.equal(find(snapshot, "mrr", "proj-rt", "USD").points[0].value, 6.5);
  assert.ok(snapshot.notes.some((note) => note.includes("1 subscription items without a flat recurring unit amount")));
  assert.equal(snapshot.series.filter((series) => series.metric === "mrr" && series.dimensions.currency === "USD").length, 1);
});

test("point in time metrics are omitted when today is outside the window", async () => {
  const snapshot = await collectSourceSnapshot(makeContext(makeRoute(baseData())), { from: "2026-08-01", to: "2026-10-31" }, NOW);
  assert.equal(snapshot.series.some((series) => series.metric === "mrr" || series.metric === "subscriptions_active"), false);
  assertSnapshotShape(snapshot);
});

test("revision is stable for identical content and changes with the content", async () => {
  const first = await collectSourceSnapshot(makeContext(makeRoute(baseData())), RANGE, NOW);
  const second = await collectSourceSnapshot(makeContext(makeRoute(baseData())), RANGE, new Date(NOW.getTime() + 60000));
  assert.equal(first.revision, second.revision);
  const changed = baseData();
  changed.transactions[0].amount = 20000;
  const third = await collectSourceSnapshot(makeContext(makeRoute(changed)), RANGE, NOW);
  assert.notEqual(first.revision, third.revision);
});

test("buckets by the configured time zone", async () => {
  const data = baseData();
  data.transactions = [
    txn("txn_z1", "2026-11-01T02:00:00Z", "charge", 1000, 50, "brl", chargeObject("ch_z1", { metadata: { appId: "sage" } })),
    txn("txn_z2", "2026-11-01T04:00:00Z", "charge", 2000, 100, "brl", chargeObject("ch_z2", { metadata: { appId: "sage" } })),
  ];
  data.subscriptions = [];
  data.invoices = [];
  const config = makeConfig({ timeZone: "America/Sao_Paulo" });
  const ctx = makeContext(makeRoute(data), { config });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  const gross = find(snapshot, "gross", "proj-sage", "BRL");
  assert.equal(valueOf(gross, "2026-10").value, 10);
  assert.equal(valueOf(gross, "2026-11").value, 20);
  const txnCall = ctx.calls.find((call) => call.path === "/v1/balance_transactions");
  assert.equal(txnCall.query["created[gte]"], String(seconds("2026-10-01T03:00:00Z")));
  assert.equal(txnCall.query["created[lt]"], String(seconds("2026-11-19T03:00:00Z")));
});

test("truncated lists mark old months unknown and the cut month partial", async () => {
  const data = baseData();
  data.transactions = [...data.transactions].reverse();
  data.subscriptions = [...data.subscriptions].sort((a, b) => b.created - a.created);
  data.invoices = [...data.invoices].sort((a, b) => b.created - a.created);
  const config = { ...makeConfig(), maxPages: 1 };
  const ctx = makeContext(makeRoute(data, { pageSize: 2 }), { config });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  const gross = find(snapshot, "gross", "proj-sage", "JPY");
  assert.deepEqual(valueOf(gross, "2026-08"), { from: "2026-08-01", to: "2026-08-31", value: null, completeness: "unknown" });
  assert.equal(valueOf(gross, "2026-11").completeness, "partial");
  assert.ok(snapshot.notes.some((note) => note.includes("balance transaction list truncated")));
  assert.ok(snapshot.notes.some((note) => note.includes("subscription list truncated")));
  assert.ok(snapshot.notes.some((note) => note.includes("invoice list truncated")));
  const canceled = find(snapshot, "subscriptions_canceled", "proj-img", "BRL");
  assert.ok(canceled.points.every((point) => point.completeness === "partial" || point.completeness === "unknown"));
});

test("a failing source yields unknown values and a note, never zero", async () => {
  const data = baseData();
  const route = makeRoute(data);
  const message = `denied for ${API_KEY}`;
  const ctx = makeContext((call) => (call.path === "/v1/subscriptions" || call.path === "/v1/invoices" ? stripeFail(403, message) : route(call)));
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  assert.ok(snapshot.notes.some((note) => note.startsWith("vbss: subscriptions query failed")));
  assert.ok(snapshot.notes.some((note) => note.startsWith("vbss: invoices query failed")));
  assert.ok(!JSON.stringify(snapshot).includes(API_KEY));
  const newSeries = find(snapshot, "subscriptions_new", "proj-img", "BRL");
  assert.ok(newSeries.points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.equal(valueOf(find(snapshot, "gross", "proj-img", "BRL"), "2026-11").value, 100);

  const lost = makeContext((call) => (call.path === "/v1/balance_transactions" ? stripeFail(403, "denied") : route(call)));
  const noMoney = await collectSourceSnapshot(lost, RANGE, NOW);
  assert.ok(noMoney.notes.some((note) => note.startsWith("vbss: balance_transactions query failed")));
  const gross = find(noMoney, "gross", "proj-img", "BRL");
  assert.ok(gross.points.every((point) => point.value === null && point.completeness === "unknown"));
  const mrr = find(noMoney, "mrr", "proj-img", "BRL");
  assert.equal(mrr.points[0].value, 10);

  const everything = makeContext(() => stripeFail(403, "denied"));
  const empty = await collectSourceSnapshot(everything, RANGE, NOW);
  assert.deepEqual(empty.series, []);
  assert.equal(empty.notes.length, 3);
  const noPoint = makeContext((call) => (call.path === "/v1/subscriptions" ? stripeFail(403, "denied") : route(call)));
  const unknownPoint = await collectSourceSnapshot(noPoint, RANGE, NOW);
  assert.deepEqual(find(unknownPoint, "mrr", "proj-img", "BRL").points, [{ from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" }]);
});

test("snapshot never exposes personal data or metadata other than appId", async () => {
  const snapshot = await collectSourceSnapshot(makeContext(makeRoute(baseData())), RANGE, NOW);
  const text = JSON.stringify(snapshot);
  for (const secret of ["private@example.test", "Private Name", "Private description", "user-secret", "cus_", "owner@example.test", "Private Business", API_KEY]) {
    assert.equal(text.includes(secret), false, secret);
  }
});

test("snapshot validates the range", async () => {
  const ctx = makeContext(makeRoute(baseData()));
  await assert.rejects(collectSourceSnapshot(ctx, { from: "2026-11-18", to: "2026-11-01" }, NOW), /before from/);
  assert.equal(json({}).status, 200);
});
