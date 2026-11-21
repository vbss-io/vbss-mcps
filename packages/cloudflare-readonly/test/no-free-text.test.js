import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHosts, parseR2Buckets } from "../src/config.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { registerTools } from "../src/tools.js";
import { ALL_FEATURES, featureRoute, json, makeContext as baseMakeContext, makeFakeServer, NOW, restFail, restOk, TOKEN, ZONE_A } from "./helpers.js";

function makeContext(route, options = {}) {
  return baseMakeContext(route, { ...options, features: { ...ALL_FEATURES, r2: options.accountId !== undefined && options.accountId !== null, ...options.features } });
}


const HOSTILE = "bob@example.com leaked id 0123456789abcdef0123456789abcdef at secret-host.internal";
const FORBIDDEN = ["bob@example.com", "0123456789abcdef0123456789abcdef", "secret-host.internal", "leaked", TOKEN];

function bodyReadFailure() {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers(),
    text: async () => {
      throw new Error(HOSTILE);
    },
  };
}

const MODES = {
  "400": () => restFail(400, HOSTILE, 1),
  "401": () => restFail(401, `${HOSTILE} ${TOKEN}`, 1),
  "403": () => restFail(403, HOSTILE, 10000),
  "404": () => restFail(404, HOSTILE, 1003),
  "429": () => restFail(429, HOSTILE, 1, { "retry-after": "0" }),
  "500": () => restFail(500, HOSTILE, 1),
  "graphql 200": () => json({ data: null, errors: [{ message: HOSTILE }, { message: HOSTILE, extensions: { code: HOSTILE } }] }),
  "graphql permission text": () => json({ data: null, errors: [{ message: `does not have access ${HOSTILE}` }] }),
  "rest 200 failure": () => json({ success: false, errors: [{ code: 1, message: HOSTILE }], result: null }),
  "not json": () => new Response(HOSTILE, { status: 200 }),
  "html error": () => new Response(`<html>${HOSTILE}</html>`, { status: 502, statusText: HOSTILE }),
  "body read": bodyReadFailure,
  "network": () => {
    throw new Error(HOSTILE);
  },
};

async function everything(route, options) {
  const ctx = makeContext(route, options);
  const server = makeFakeServer();
  registerTools(server, { client: ctx.client, config: ctx.config, now: () => NOW });
  const outputs = [
    JSON.stringify(await collectSourceHealth(ctx, NOW)),
    JSON.stringify(await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-18" }, NOW)),
  ];
  const calls = [
    ["list_zones", {}],
    ["zone_traffic", { zone: ZONE_A, from: "2026-10-01", to: "2026-11-18" }],
    ["host_traffic", { zone: ZONE_A, from: "2026-11-01", to: "2026-11-18" }],
    ["ssl_certificates", { zone: ZONE_A }],
    ["r2_usage", { from: "2026-10-01", to: "2026-11-18" }],
    ["billing_summary", {}],
    ["security_events", { zone: ZONE_A, from: "2026-11-01", to: "2026-11-18" }],
    ["source_health", {}],
    ["source_snapshot", { from: "2026-10-01", to: "2026-11-18" }],
  ];
  for (const [name, args] of calls) outputs.push(JSON.stringify(await server.call(name, args)));
  return outputs;
}

const OPTIONS = {
  zones: [{ zoneTag: ZONE_A, project: "alpha" }],
  accountId: "acc1",
  hosts: parseHosts("app.example.net:alpha"),
  r2Buckets: parseR2Buckets("media:alpha"),
};

for (const [name, mode] of Object.entries(MODES)) {
  test(`no Cloudflare free text reaches any output when every call fails with ${name}`, async () => {
    const outputs = await everything(mode, OPTIONS);
    for (const output of outputs) {
      for (const forbidden of FORBIDDEN) assert.ok(!output.includes(forbidden), `${name}: leaked ${forbidden}`);
    }
  });

  test(`no Cloudflare free text reaches any output when only the data calls fail with ${name}`, async () => {
    const healthy = featureRoute();
    const outputs = await everything((call, index) => (call.path.endsWith("/tokens/verify") ? healthy(call, index) : mode(call, index)), OPTIONS);
    for (const output of outputs) {
      for (const forbidden of FORBIDDEN) assert.ok(!output.includes(forbidden), `${name}: leaked ${forbidden}`);
    }
  });
}

test("hostile text inside successful payloads never reaches notes or details", async () => {
  const route = featureRoute({
    verify: { status: HOSTILE, expires_on: "2027-06-01T00:00:00Z" },
    subscription: { price: 10, currency: "USD", frequency: "monthly", rate_plan: { public_name: HOSTILE } },
    packs: [{ type: HOSTILE, status: "active", hosts: ["ok.example.com"], certificates: [{ expires_on: "2027-02-01T00:00:00Z" }] }],
  });
  const ctx = makeContext(route, OPTIONS);
  const text = JSON.stringify([await collectSourceHealth(ctx, NOW), await collectSourceSnapshot(ctx, { from: "2026-11-01", to: "2026-11-18" }, NOW)]);
  for (const forbidden of ["bob@example.com", "0123456789abcdef0123456789abcdef"]) assert.ok(!text.includes(forbidden));
  assert.equal(restOk(1).status, 200);
});

test("the hostile detail is kept off the error object enumeration", async () => {
  const ctx = makeContext(() => restFail(403, HOSTILE, 10000));
  await assert.rejects(ctx.client.get("/zones/0123456789abcdef0123456789abcdef"), (error) => {
    assert.equal(error.message, "permission denied (/zones/:id)");
    assert.ok(!JSON.stringify(error).includes("bob@example.com"));
    assert.ok(!error.message.includes("0123456789abcdef"));
    return true;
  });
});
