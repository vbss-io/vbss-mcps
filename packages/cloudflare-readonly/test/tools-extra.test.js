import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHosts } from "../src/config.js";
import { registerTools } from "../src/tools.js";
import {
  ACCOUNT,
  cacheRow,
  featureRoute,
  hostRow,
  json,
  makeContext as baseMakeContext,
  ALL_FEATURES,
  makeFakeServer,
  NOW,
  opsRow,
  parseText,
  restFail,
  securityRow,
  storageRow,
  TOKEN,
  ZONE_A,
} from "./helpers.js";

function makeContext(route, options = {}) {
  return baseMakeContext(route, { ...options, features: { ...ALL_FEATURES, r2: options.accountId !== undefined && options.accountId !== null, ...options.features } });
}

const ONE_ZONE = [{ zoneTag: ZONE_A, project: "alpha" }];

function register(data, options = {}) {
  const ctx = makeContext(featureRoute(data), { zones: ONE_ZONE, ...options });
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
  return { server, ctx };
}

test("host_traffic returns per host daily rows with the mapped project and notes", async () => {
  const { server } = register(
    {
      hostRows: [hostRow("2026-11-16", "app.example.net", 200, 90), hostRow("2026-11-16", "app.example.net", 521, 10), hostRow("2026-11-16", "x.example.net", 200, 4)],
      cacheRows: [cacheRow("2026-11-16", "app.example.net", "hit", 50), cacheRow("2026-11-16", "app.example.net", "miss", 50)],
    },
    { hosts: parseHosts("app.example.net:alpha") }
  );
  const output = parseText(await server.call("host_traffic", { zone: ZONE_A, from: "2026-10-01", to: "2026-11-18" }));
  assert.equal(output.from, "2026-10-20");
  assert.deepEqual(output.hosts.map((host) => [host.host, host.project]), [
    ["app.example.net", "alpha"],
    ["x.example.net", "unmapped"],
  ]);
  const day = output.hosts[0].days[0];
  assert.deepEqual([day.date, day.requests, day.r52x, day.ratio52x, day.cacheRatio], ["2026-11-16", 100, 10, 0.1, 0.5]);
  assert.ok(output.notes.some((note) => /days before 2026-10-20/.test(note)));
});

test("host_traffic notes an unavailable cache ratio and refuses when disabled, unconfigured or out of retention", async () => {
  const cacheFail = register({ cacheRows: () => json({ data: null, errors: [{ message: "unknown field cacheStatus" }] }) }, { hosts: parseHosts("app.example.net:alpha") });
  const output = parseText(await cacheFail.server.call("host_traffic", { zone: ZONE_A, from: "2026-11-16", to: "2026-11-17" }));
  assert.ok(output.notes.some((note) => /cache ratio unavailable: dataset unavailable/.test(note)));
  const off = register({});
  const disabled = await off.server.call("host_traffic", { zone: ZONE_A, from: "2026-11-16", to: "2026-11-17" });
  assert.equal(disabled.isError, true);
  assert.match(disabled.content[0].text, /CLOUDFLARE_HOSTS is not set/);
  const on = register({}, { hosts: parseHosts("app.example.net:alpha") });
  const unknown = await on.server.call("host_traffic", { zone: "ffff", from: "2026-11-16", to: "2026-11-17" });
  assert.match(unknown.content[0].text, /not configured/);
  const old = await on.server.call("host_traffic", { zone: ZONE_A, from: "2026-08-01", to: "2026-08-02" });
  assert.match(old.content[0].text, /outside the adaptive retention/);
  assert.equal(on.ctx.calls.length, 0);
  const denied = register({ hostRows: () => restFail(403, `no ${TOKEN}`, 10000) }, { hosts: parseHosts("app.example.net:alpha") });
  const failed = await denied.server.call("host_traffic", { zone: ZONE_A, from: "2026-11-16", to: "2026-11-17" });
  assert.equal(failed.isError, true);
  assert.ok(!failed.content[0].text.includes(TOKEN));
});

test("ssl_certificates lists the soonest certificate per type", async () => {
  const { server } = register({
    packs: [{ type: "universal", status: "active", hosts: ["a.test"], certificates: [{ expires_on: "2027-01-05T00:00:00Z" }] }],
  });
  const output = parseText(await server.call("ssl_certificates", { zone: ZONE_A }));
  assert.equal(output.soonestDaysToExpiry, 47);
  assert.deepEqual(output.certificates[0], { type: "universal", expiresAt: "2027-01-05T00:00:00.000Z", daysToExpiry: 47 });
  const denied = register({ packs: () => restFail(403, "no", 10000) });
  assert.equal((await denied.server.call("ssl_certificates", { zone: ZONE_A })).isError, true);
  const unknown = await server.call("ssl_certificates", { zone: "zzz" });
  assert.match(unknown.content[0].text, /not configured/);
});

test("r2_usage returns the estimate per month and bucket with the pricing constants", async () => {
  const days = Array.from({ length: 31 }, (_, index) => `2026-10-${String(index + 1).padStart(2, "0")}T00:00:00Z`);
  const { server } = register(
    {
      r2Storage: days.map((day) => storageRow(day, "media", 30e9)),
      r2Operations: [opsRow("2026-10-05T00:00:00Z", "media", "GetObject", 11000000)],
    },
    { accountId: ACCOUNT }
  );
  const output = parseText(await server.call("r2_usage", { from: "2026-10-01", to: "2026-11-18" }));
  assert.equal(output.pricing.source, "https://developers.cloudflare.com/r2/pricing/");
  assert.equal(output.pricing.checkedAt, "2026-11-20");
  const october = output.months.find((month) => month.month === "2026-10");
  assert.ok(Math.abs(october.estimateUsd - (20 * 0.015 + 0.36)) < 1e-9);
  assert.equal(october.completeness, "complete");
  assert.equal(october.buckets[0].bucket, "media");
  assert.deepEqual(output.months.find((month) => month.month === "2026-11"), { month: "2026-11", storageGbMonth: null, estimateUsd: null, buckets: [], completeness: "unknown" });
  assert.ok(output.series.length > 0);
  assert.deepEqual(output.problems, []);
});

test("r2_usage reports dataset problems as classes and refuses without an account id", async () => {
  const { server } = register({ r2Storage: () => restFail(403, `no ${TOKEN}`, 10000) }, { accountId: ACCOUNT });
  const output = parseText(await server.call("r2_usage", { from: "2026-11-01", to: "2026-11-18" }));
  assert.deepEqual(output.problems, ["2026-11 storage: permission denied (r2 storage)"]);
  assert.ok(!JSON.stringify(output).includes(TOKEN));
  const off = register({});
  const refused = await off.server.call("r2_usage", { from: "2026-11-01", to: "2026-11-18" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /r2 is disabled: add r2 to CLOUDFLARE_FEATURES/);
  const bad = await register({}, { accountId: ACCOUNT }).server.call("r2_usage", { from: "x", to: "y" });
  assert.equal(bad.isError, true);
});

test("billing_summary reports zone and account subscriptions and errors as classes", async () => {
  const subscription = { price: 20, currency: "USD", frequency: "monthly", state: "Paid", current_period_end: "2026-12-18T12:00:00Z" };
  const { server } = register({ subscription, accountSubscriptions: [subscription] }, { accountId: ACCOUNT });
  const output = parseText(await server.call("billing_summary"));
  assert.equal(output.zones[0].monthlyUsd, 20);
  assert.equal(output.zones[0].daysToRenewal, 30);
  assert.equal(output.account.monthlyUsd, 20);
  const denied = register({ subscription: () => restFail(403, "no", 10000), accountSubscriptions: () => restFail(403, "no", 10000) }, { accountId: ACCOUNT });
  const failed = parseText(await denied.server.call("billing_summary"));
  assert.equal(failed.zones[0].error, "permission denied (subscription)");
  assert.equal(failed.account.error, "permission denied (account subscriptions)");
  const noAccount = parseText(await register({ subscription }).server.call("billing_summary"));
  assert.equal(noAccount.account, null);
});

test("security_events returns aggregated groups only", async () => {
  const { server, ctx } = register({
    securityRows: [securityRow("2026-11-16", "block", "waf", 7), securityRow("2026-11-17", "block", "waf", 3), securityRow("2026-11-17", "log", "bic", 2)],
  });
  const output = parseText(await server.call("security_events", { zone: ZONE_A, from: "2026-11-16", to: "2026-11-17" }));
  assert.deepEqual(output.groups, [
    { action: "block", source: "waf", total: 10, days: [{ date: "2026-11-16", count: 7 }, { date: "2026-11-17", count: 3 }] },
    { action: "log", source: "bic", total: 2, days: [{ date: "2026-11-17", count: 2 }] },
  ]);
  assert.ok(!/clientIP|userAgent/.test(JSON.stringify(ctx.calls.map((call) => call.body))));
  const old = await server.call("security_events", { zone: ZONE_A, from: "2026-08-01", to: "2026-08-02" });
  assert.match(old.content[0].text, /outside the adaptive retention/);
  const denied = register({ securityRows: () => restFail(403, "no", 10000) });
  assert.equal((await denied.server.call("security_events", { zone: ZONE_A, from: "2026-11-16", to: "2026-11-17" })).isError, true);
});
