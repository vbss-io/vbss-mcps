import { test } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_RESOURCE_NAMES, listAdminResource, loadInstrumentation, probeAdminApi } from "../src/admin.js";
import { assertReadOnlyRequest, GoogleApiError } from "../src/http.js";
import { registerTools } from "../src/tools.js";
import { createEnv, jsonResponse, makeFakeServer, parseText } from "./helpers.js";

const ADMIN = "https://analyticsadmin.googleapis.com/v1beta/properties/111111111";

function adminApi(overrides = {}) {
  return async (call) => {
    const resource = call.url.split("?")[0].split("/").pop();
    if (overrides[resource]) return overrides[resource](call);
    return {
      keyEvents: {
        keyEvents: [
          { name: "properties/1/keyEvents/9", eventName: "sign_up", createTime: "2026-01-02T03:04:05Z", countingMethod: "ONCE_PER_EVENT", custom: true },
          { eventName: "bad name with spaces" },
          { eventName: "purchase", createTime: 7, deletable: true },
        ],
      },
      customDimensions: {
        customDimensions: [
          { name: "properties/1/customDimensions/1", parameterName: "plan_tier", displayName: "Plan tier of Jane", scope: "EVENT" },
          { parameterName: "has space" },
        ],
      },
      customMetrics: {
        customMetrics: [{ parameterName: "credits", displayName: "Credits", scope: "EVENT", measurementUnit: "STANDARD" }],
      },
    }[resource];
  };
}

test("listAdminResource maps key events, drops unsafe names and never copies free text", async () => {
  const env = createEnv({ api: adminApi() });
  const result = await listAdminResource(env.client, "111111111", "keyEvents");
  assert.equal(result.available, true);
  assert.equal(result.error, null);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.items, [
    { eventName: "sign_up", countingMethod: "ONCE_PER_EVENT", createTime: "2026-01-02T03:04:05Z", custom: true },
    { eventName: "purchase", countingMethod: null, createTime: null, custom: false },
  ]);
  assert.equal(env.apiCalls[0].method, "GET");
  assert.equal(env.apiCalls[0].url, `${ADMIN}/keyEvents?pageSize=200`);
});

test("listAdminResource keeps only parameter name, scope and unit for custom definitions", async () => {
  const env = createEnv({ api: adminApi() });
  const dimensions = await listAdminResource(env.client, "111111111", "customDimensions");
  assert.deepEqual(dimensions.items, [{ parameterName: "plan_tier", scope: "EVENT" }]);
  assert.equal(dimensions.skipped, 1);
  const metrics = await listAdminResource(env.client, "111111111", "customMetrics");
  assert.deepEqual(metrics.items, [{ parameterName: "credits", scope: "EVENT", measurementUnit: "STANDARD" }]);
  assert.ok(!JSON.stringify([dimensions, metrics]).includes("Jane"));
});

test("listAdminResource follows page tokens up to the page cap", async () => {
  const env = createEnv({
    api: async (call, n) => ({
      keyEvents: [{ eventName: `event_${n}` }],
      nextPageToken: `token-${n}`,
    }),
  });
  const result = await listAdminResource(env.client, "111111111", "keyEvents", { maxPages: 3 });
  assert.deepEqual(result.items.map((item) => item.eventName), ["event_1", "event_2", "event_3"]);
  assert.equal(env.apiCalls.length, 3);
  assert.match(env.apiCalls[1].url, /pageToken=token-1$/);

  const finite = createEnv({ api: async (_call, n) => (n === 1 ? { keyEvents: [{ eventName: "a" }], nextPageToken: "x" } : { keyEvents: [{ eventName: "b" }] }) });
  assert.equal((await listAdminResource(finite.client, "111111111", "keyEvents")).items.length, 2);
  assert.equal(finite.apiCalls.length, 2);
});

test("listAdminResource turns failures into error classes without the API text", async () => {
  const cases = [
    [403, "permission denied (keyEvents)"],
    [401, "unauthorized (keyEvents)"],
    [404, "not found (keyEvents)"],
    [400, "bad request (keyEvents)"],
    [429, "rate limited"],
    [500, "google error 500"],
  ];
  for (const [status, expected] of cases) {
    const env = createEnv({ api: async () => jsonResponse(status, { error: { message: "leaky text jane@example.com project 42" } }) });
    const result = await listAdminResource(env.client, "111111111", "keyEvents");
    assert.deepEqual(result, { available: false, error: expected, items: [], skipped: 0 });
  }
  const network = createEnv({
    api: async () => {
      throw new Error("ECONNRESET");
    },
  });
  assert.equal((await listAdminResource(network.client, "111111111", "keyEvents")).error, "network error");
});

test("probeAdminApi asks for a single key event and reports availability", async () => {
  const ok = createEnv({ api: adminApi() });
  assert.deepEqual(await probeAdminApi(ok.client, "111111111"), { available: true, error: null });
  assert.equal(ok.apiCalls[0].url, `${ADMIN}/keyEvents?pageSize=1`);
  const denied = createEnv({ api: async () => jsonResponse(403, {}) });
  assert.deepEqual(await probeAdminApi(denied.client, "111111111"), { available: false, error: "permission denied (keyEvents)" });
});

test("loadInstrumentation reads the three resources independently", async () => {
  const env = createEnv({ api: adminApi({ customMetrics: () => jsonResponse(403, {}) }) });
  const result = await loadInstrumentation(env.client, { id: "111111111", project: "acme-site" });
  assert.deepEqual(ADMIN_RESOURCE_NAMES, ["keyEvents", "customDimensions", "customMetrics"]);
  assert.deepEqual(result.property, { id: "111111111", project: "acme-site" });
  assert.equal(result.adminApiAvailable, true);
  assert.equal(result.keyEvents.available, true);
  assert.equal(result.customDimensions.items.length, 1);
  assert.equal(result.customMetrics.available, false);
  assert.equal(result.customMetrics.error, "permission denied (customMetrics)");
  const down = createEnv({ api: async () => jsonResponse(403, {}) });
  assert.equal((await loadInstrumentation(down.client, { id: "111111111", project: "acme-site" })).adminApiAvailable, false);
});

test("list_instrumentation lists every property by default and one on request", async () => {
  const env = createEnv({ api: adminApi() });
  const server = makeFakeServer();
  registerTools(server, env.ctx);
  const all = parseText(await server.call("list_instrumentation", {}));
  assert.deepEqual(all.properties.map((entry) => entry.property.project), ["acme-site", "globex-app"]);
  assert.equal(all.properties[0].keyEvents.items[0].eventName, "sign_up");
  assert.ok(env.apiCalls.every((call) => call.method === "GET"));
  assert.equal(env.apiCalls.length, 6);

  const one = parseText(await server.call("list_instrumentation", { property: "globex-app" }));
  assert.equal(one.properties.length, 1);
  assert.equal(one.properties[0].property.id, "222222222");
  assert.ok(env.apiCalls.at(-1).url.includes("/properties/222222222/"));
});

test("list_instrumentation refuses properties outside the allow list and reports unavailable Admin API per section", async () => {
  const env = createEnv({ api: async () => jsonResponse(403, { error: { message: "Admin API has not been used" } }) });
  const server = makeFakeServer();
  registerTools(server, env.ctx);
  const refused = await server.call("list_instrumentation", { property: "999" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /not allowed/);
  assert.equal(env.apiCalls.length, 0);
  const result = parseText(await server.call("list_instrumentation", { property: "acme-site" }));
  assert.equal(result.properties[0].adminApiAvailable, false);
  assert.equal(result.properties[0].keyEvents.error, "permission denied (keyEvents)");
  assert.ok(!JSON.stringify(result).includes("has not been used"));
  assert.match(server.tools.get("list_instrumentation").description, /Admin API/);
});

test("the client only sends GET and the allow-listed read-only report POSTs to Google Analytics hosts", async () => {
  const data = "https://analyticsdata.googleapis.com/v1beta/properties/1";
  assert.doesNotThrow(() => assertReadOnlyRequest("GET", `${ADMIN}/keyEvents?pageSize=1`));
  assert.doesNotThrow(() => assertReadOnlyRequest("POST", `${data}:runReport`));
  assert.doesNotThrow(() => assertReadOnlyRequest("POST", `${data}:runRealtimeReport`));
  const blocked = [
    ["POST", `${data}:runFunnelReport`],
    ["POST", `${data}:batchRunReports`],
    ["POST", `${ADMIN}/keyEvents`],
    ["POST", `${ADMIN}:runReport`],
    ["PATCH", `${ADMIN}/keyEvents/1`],
    ["DELETE", `${ADMIN}/keyEvents/1`],
    ["PUT", `${data}:runReport`],
    ["GET", "https://example.com/v1beta/properties/1"],
    ["GET", "http://analyticsdata.googleapis.com/v1beta/properties/1"],
    ["GET", "not a url"],
  ];
  for (const [method, url] of blocked) {
    assert.throws(() => assertReadOnlyRequest(method, url), GoogleApiError, `${method} ${url}`);
  }
  const env = createEnv();
  await assert.rejects(env.client.request("POST", `${ADMIN}/keyEvents`, {}), /Blocked request: POST \/v1beta\/properties\/111111111\/keyEvents/);
  await assert.rejects(env.client.request("DELETE", `${ADMIN}/keyEvents/1`), /not a read-only endpoint/);
  assert.equal(env.apiCalls.length, 0);
});
