import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_API_VERSION, envName, loadConfig, parseAccountKeys, parseApiKey, parseAppProjects } from "../src/config.js";

const KEY = "rk_live_51AbCdEfGhIjKlMnOp";
const baseEnv = () => ({ STRIPE_ACCOUNTS: "vbss", STRIPE_VBSS_API_KEY: KEY });

test("loads a minimal configuration with defaults", () => {
  const config = loadConfig(baseEnv());
  assert.deepEqual(config.accounts, [{ key: "vbss", label: "vbss", apiKey: KEY, mode: "live", project: null }]);
  assert.deepEqual(config.appProjects, {});
  assert.equal(config.timeZone, "UTC");
  assert.equal(config.apiVersion, DEFAULT_API_VERSION);
});

test("loads several accounts, labels, projects, app map, time zone and api version", () => {
  const config = loadConfig({
    STRIPE_ACCOUNTS: "vbss, Other_2",
    STRIPE_VBSS_API_KEY: KEY,
    STRIPE_VBSS_LABEL: "Main",
    STRIPE_VBSS_PROJECT: "proj-main",
    STRIPE_OTHER_2_API_KEY: "rk_test_abc123",
    STRIPE_APP_PROJECTS: "indigo:proj-img, ridge-line:proj-rt",
    STRIPE_TIMEZONE: "America/Sao_Paulo",
    STRIPE_API_VERSION: "2025-03-31.basil",
  });
  assert.equal(config.accounts[0].label, "Main");
  assert.equal(config.accounts[0].project, "proj-main");
  assert.equal(config.accounts[1].mode, "test");
  assert.equal(config.accounts[1].key, "Other_2");
  assert.deepEqual(config.appProjects, { indigo: "proj-img", "ridge-line": "proj-rt" });
  assert.equal(config.timeZone, "America/Sao_Paulo");
  assert.equal(config.apiVersion, "2025-03-31.basil");
  assert.equal(envName("Other_2", "API_KEY"), "STRIPE_OTHER_2_API_KEY");
});

test("refuses secret keys at startup with an explanation and without echoing the value", () => {
  const secret = "sk_live_SuperSecretValue123";
  assert.throws(
    () => loadConfig({ STRIPE_ACCOUNTS: "vbss", STRIPE_VBSS_API_KEY: secret }),
    (error) => {
      assert.match(error.message, /STRIPE_VBSS_API_KEY is a secret key/);
      assert.match(error.message, /restricted key/);
      assert.match(error.message, /Read-only/);
      assert.ok(!error.message.includes(secret));
      return true;
    }
  );
});

test("refuses publishable, malformed and missing keys", () => {
  assert.throws(() => parseApiKey("vbss", "pk_live_abc123"), /must be a restricted key/);
  assert.throws(() => parseApiKey("vbss", "rk_live_"), /must be a restricted key/);
  assert.throws(() => parseApiKey("vbss", "  "), /STRIPE_VBSS_API_KEY environment variable is required/);
  assert.throws(() => parseApiKey("vbss", undefined), /required/);
  assert.equal(parseApiKey("vbss", ` ${KEY} `).apiKey, KEY);
});

test("validates account keys", () => {
  assert.throws(() => parseAccountKeys(undefined), /STRIPE_ACCOUNTS is required/);
  assert.throws(() => parseAccountKeys(" , "), /STRIPE_ACCOUNTS is required/);
  assert.throws(() => parseAccountKeys("bad key"), /Invalid account key/);
  assert.throws(() => parseAccountKeys("vbss,VBSS"), /Duplicate account/);
});

test("validates the app to project mapping", () => {
  assert.deepEqual(parseAppProjects(undefined), {});
  assert.throws(() => parseAppProjects("indigo"), /expected appId:project/);
  assert.throws(() => parseAppProjects("indigo:.."), /expected appId:project/);
  assert.throws(() => parseAppProjects("bad app:proj"), /expected appId:project/);
  assert.throws(() => parseAppProjects("a:one,a:two"), /Duplicate app/);
});

test("validates project, time zone and api version", () => {
  assert.throws(() => loadConfig({ ...baseEnv(), STRIPE_VBSS_PROJECT: "bad project" }), /STRIPE_VBSS_PROJECT contains invalid/);
  assert.throws(() => loadConfig({ ...baseEnv(), STRIPE_TIMEZONE: "Mars/Base" }), /not a valid IANA time zone/);
  assert.throws(() => loadConfig({ ...baseEnv(), STRIPE_API_VERSION: "latest" }), /STRIPE_API_VERSION must look like/);
});
