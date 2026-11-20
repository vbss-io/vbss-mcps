import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { loadConfig, parseAccounts, tokenEnvName } from "../src/config.js";

const STATE = path.resolve("/ig/state.json");
const base = {
  INSTAGRAM_ACCOUNTS: "ridgeline:proj-1,indigo:proj-2",
  INSTAGRAM_RIDGELINE_TOKEN: "tok-aaaa",
  INSTAGRAM_INDIGO_TOKEN: "tok-bbbb",
  INSTAGRAM_STATE_FILE: STATE,
};

test("tokenEnvName upper-cases and maps dashes", () => {
  assert.equal(tokenEnvName("ridge-line"), "INSTAGRAM_RIDGE_LINE_TOKEN");
});

test("parseAccounts validates entries and duplicates", () => {
  assert.deepEqual(parseAccounts("a:p1, b:p2").map((item) => item.key), ["a", "b"]);
  assert.throws(() => parseAccounts(""), /INSTAGRAM_ACCOUNTS is required/);
  assert.throws(() => parseAccounts("a"), /expected key:project/);
  assert.throws(() => parseAccounts("a:.."), /expected key:project/);
  assert.throws(() => parseAccounts("a b:p"), /expected key:project/);
  assert.throws(() => parseAccounts("a:p1,a:p2"), /Duplicate account/);
  assert.throws(() => parseAccounts("a-b:p1,a_b:p2"), /Duplicate account/);
});

test("loadConfig reads accounts, tokens, state file, timezone and version", () => {
  const config = loadConfig({ ...base, INSTAGRAM_TIMEZONE: "America/Sao_Paulo", INSTAGRAM_API_VERSION: "v26.0" });
  assert.equal(config.accounts.length, 2);
  assert.equal(config.accounts[0].seedToken, "tok-aaaa");
  assert.equal(config.accounts[0].envName, "INSTAGRAM_RIDGELINE_TOKEN");
  assert.equal(config.stateFile, STATE);
  assert.equal(config.timezone, "America/Sao_Paulo");
  assert.equal(config.apiVersion, "v26.0");
  const defaults = loadConfig(base);
  assert.equal(defaults.timezone, "UTC");
  assert.equal(defaults.apiVersion, "v27.0");
});

test("loadConfig fails fast naming the missing variable without echoing values", () => {
  assert.throws(() => loadConfig({ ...base, INSTAGRAM_INDIGO_TOKEN: "" }), /INSTAGRAM_INDIGO_TOKEN environment variable is required/);
  assert.throws(() => loadConfig({ ...base, INSTAGRAM_STATE_FILE: "" }), /INSTAGRAM_STATE_FILE environment variable is required/);
  assert.throws(() => loadConfig({ ...base, INSTAGRAM_STATE_FILE: "relative/state.json" }), /must be an absolute path/);
  assert.throws(() => loadConfig({ ...base, INSTAGRAM_TIMEZONE: "Mars/Base" }), /not a valid IANA timezone/);
  assert.throws(() => loadConfig({ ...base, INSTAGRAM_API_VERSION: "27" }), /must look like v27.0/);
  assert.throws(() => loadConfig({}), /INSTAGRAM_ACCOUNTS is required/);
  try {
    loadConfig({ ...base, INSTAGRAM_STATE_FILE: "tok-aaaa" });
    assert.fail("expected failure");
  } catch (error) {
    assert.ok(!error.message.includes("tok-aaaa"));
  }
});

test("INSTAGRAM_<KEY>_TOKEN_FORCE marks the seed as explicitly newer", () => {
  const config = loadConfig({ ...base, INSTAGRAM_RIDGELINE_TOKEN_FORCE: "true", INSTAGRAM_INDIGO_TOKEN_FORCE: "no" });
  assert.equal(config.accounts[0].forceSeed, true);
  assert.equal(config.accounts[1].forceSeed, false);
  assert.equal(loadConfig({ ...base, INSTAGRAM_RIDGELINE_TOKEN_FORCE: "1" }).accounts[0].forceSeed, true);
  assert.equal(loadConfig(base).accounts[0].forceSeed, false);
});
