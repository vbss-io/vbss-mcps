import { test } from "node:test";
import assert from "node:assert/strict";
import { registerTools } from "../src/tools.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { INSPECT_URL } from "../src/inspection.js";
import { createEnv, jsonResponse, makeFakeServer } from "./helpers.js";

const EMAIL = "jane.doe@example.test";
const ACME = { siteUrl: "https://www.acme.test/", project: "acme-site" };

function leaky(status) {
  return jsonResponse(status, { error: { status: "PERMISSION_DENIED", message: `User ${EMAIL} cannot access property secret-client.test` } });
}

function assertClean(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.ok(!text.includes(EMAIL), "email leaked");
  assert.ok(!text.includes("secret-client"), "free text leaked");
  assert.ok(!text.includes("cannot access"), "free text leaked");
}

test("tool errors carry a class and no Google free text", async () => {
  const env = createEnv({ api: async () => leaky(403) });
  const server = makeFakeServer();
  registerTools(server, env.ctx);
  const result = await server.call("search_analytics", { site: "acme-site", from: "2026-10-01", to: "2026-10-31" });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "Error: Google API HTTP 403 PERMISSION_DENIED");
  assertClean(result.content[0].text);
});

test("snapshot notes and enrichment notes carry only classes", async () => {
  const env = createEnv({
    sites: [ACME],
    extraConfig: {
      features: new Set(["devices", "countries", "opportunities", "sitemaps"]),
      types: ["image"],
      brandRegexes: new Map([["acme-site", "acme"]]),
      pageGroups: new Map([["acme-site", [{ name: "g", matches: () => true }]]]),
      inspectUrls: new Map([[ACME.siteUrl, ["https://www.acme.test/a"]]]),
    },
    api: async (call) => {
      if (call.body?.dimensions?.length === 0) return { rows: [{ keys: [], clicks: 1, impressions: 2, ctr: 0.5, position: 3 }] };
      return leaky(403);
    },
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-11-01", to: "2026-11-18" });
  assert.ok(snapshot.notes.length >= 8);
  assertClean(snapshot);
  assert.ok(snapshot.notes.some((note) => /permission denied \(searchAnalytics\)/.test(note)));
  assert.ok(snapshot.notes.some((note) => /sitemaps list failed, permission denied \(sitemaps\)/.test(note)));
  assert.ok(snapshot.notes.some((note) => /url inspection unavailable, permission denied \(urlInspection\)/.test(note)));
});

test("a failing base query note carries a class, not the Google message", async () => {
  const env = createEnv({ sites: [ACME], api: async () => leaky(403) });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.deepEqual(snapshot.notes, ["acme-site (https://www.acme.test/): query for 2026-10 failed (403): permission denied (searchAnalytics)"]);
});

test("health problems and details carry only classes", async () => {
  const lookup = createEnv({ sites: [ACME], api: async () => leaky(403) });
  const failed = await collectSourceHealth(lookup.ctx);
  assertClean(failed);
  assert.equal(failed.details["acme-site.error"], "permission denied (sites)");
  const query = createEnv({
    sites: [ACME],
    extraConfig: { features: new Set(["sitemaps"]), inspectUrls: new Map([[ACME.siteUrl, ["https://www.acme.test/a"]]]) },
    api: async (call) => {
      if (call.url === INSPECT_URL || call.url.endsWith("/sitemaps")) return leaky(403);
      if (call.method === "GET") return { permissionLevel: "siteOwner" };
      return jsonResponse(500, { error: { message: `boom ${EMAIL}` } });
    },
  });
  const second = await collectSourceHealth(query.ctx);
  assertClean(second);
  assert.equal(second.details["acme-site.error"], "search console error 500 (searchAnalytics)");
  assert.match(second.problems[0], /query failed \(500\): search console error 500 \(searchAnalytics\)$/);
});

test("token endpoint errors never echo the description or a free text error", async () => {
  const env = createEnv({
    token: async () => jsonResponse(400, { error: "invalid_grant", error_description: `Bad account ${EMAIL}` }),
  });
  const health = await collectSourceHealth(env.ctx);
  assertClean(health);
  assert.equal(health.problems[0], "token exchange failed: Token exchange failed (HTTP 400, invalid_grant)");
  const odd = createEnv({ token: async () => jsonResponse(400, { error: EMAIL }) });
  await assert.rejects(odd.auth.getToken(), (error) => error.message === "Token exchange failed (HTTP 400)" && error.code === null);
});

test("an unexpected non Google token error is described without its text", async () => {
  const env = createEnv();
  env.ctx.auth.getToken = async () => {
    throw new Error(`weird ${EMAIL}`);
  };
  const health = await collectSourceHealth(env.ctx);
  assertClean(health);
  assert.equal(health.problems[0], "token exchange failed: unexpected error");
});
