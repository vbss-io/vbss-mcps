import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, parseZones } from "../src/config.js";

test("parseZones reads zoneTag:project pairs and trims spaces", () => {
  assert.deepEqual(parseZones(" aaa111:alpha , bbb222:beta.site "), [
    { zoneTag: "aaa111", project: "alpha" },
    { zoneTag: "bbb222", project: "beta.site" },
  ]);
});

test("parseZones rejects empty, malformed and duplicate entries", () => {
  assert.throws(() => parseZones(undefined), /CLOUDFLARE_ZONES is required/);
  assert.throws(() => parseZones(" , "), /CLOUDFLARE_ZONES is required/);
  assert.throws(() => parseZones("aaa111"), /expected zoneTag:project/);
  assert.throws(() => parseZones("aaa111:"), /expected zoneTag:project/);
  assert.throws(() => parseZones("aa/a:alpha"), /expected zoneTag:project/);
  assert.throws(() => parseZones("aaa111:al pha"), /expected zoneTag:project/);
  assert.throws(() => parseZones("aaa111:alpha,aaa111:beta"), /Duplicate zone "aaa111"/);
});

test("loadConfig requires the token and zones and reads the optional account id", () => {
  assert.throws(() => loadConfig({ CLOUDFLARE_ZONES: "aaa:alpha" }), /CLOUDFLARE_API_TOKEN/);
  assert.throws(() => loadConfig({ CLOUDFLARE_API_TOKEN: "tok" }), /CLOUDFLARE_ZONES/);
  assert.throws(
    () => loadConfig({ CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_ZONES: "aaa:alpha", CLOUDFLARE_ACCOUNT_ID: "bad id/" }),
    /CLOUDFLARE_ACCOUNT_ID/
  );
  assert.deepEqual(loadConfig({ CLOUDFLARE_API_TOKEN: " tok ", CLOUDFLARE_ZONES: "aaa:alpha" }), {
    token: "tok",
    restToken: "tok",
    accountId: null,
    zones: [{ zoneTag: "aaa", project: "alpha" }],
    hosts: [],
    r2Buckets: [],
    features: { hosts: false, r2: false, security: false, certificates: false, subscriptions: false },
  });
  assert.equal(
    loadConfig({ CLOUDFLARE_API_TOKEN: "tok", CLOUDFLARE_ZONES: "aaa:alpha", CLOUDFLARE_ACCOUNT_ID: "acc1" }).accountId,
    "acc1"
  );
});

test("loadConfig reads process.env by default", () => {
  const saved = { token: process.env.CLOUDFLARE_API_TOKEN, zones: process.env.CLOUDFLARE_ZONES };
  process.env.CLOUDFLARE_API_TOKEN = "envtoken";
  process.env.CLOUDFLARE_ZONES = "zzz:gamma";
  try {
    assert.equal(loadConfig().token, "envtoken");
  } finally {
    if (saved.token === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = saved.token;
    if (saved.zones === undefined) delete process.env.CLOUDFLARE_ZONES;
    else process.env.CLOUDFLARE_ZONES = saved.zones;
  }
});
