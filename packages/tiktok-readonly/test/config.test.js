import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAccounts, loadConfig, parseEnvFile, seedEnvName } from "../src/config.js";
import { STATE_DIR } from "./helpers.js";

const BASE = {
  TIKTOK_CLIENT_KEY: "key-1",
  TIKTOK_CLIENT_SECRET: "secret-value-1",
  TIKTOK_REDIRECT_URI: "https://example.net/",
  TIKTOK_ACCOUNTS: "retro:proj-a,imag:proj-b",
  TIKTOK_STATE_DIR: STATE_DIR,
};

test("loadConfig parses a full environment with defaults", () => {
  const config = loadConfig({ ...BASE, TIKTOK_RETRO_REFRESH_TOKEN: "rft.seedseedseed" });
  assert.equal(config.clientKey, "key-1");
  assert.equal(config.timezone, "UTC");
  assert.equal(config.pkce, false);
  assert.deepEqual(config.accounts, [
    { key: "retro", project: "proj-a", seedRefreshToken: "rft.seedseedseed" },
    { key: "imag", project: "proj-b", seedRefreshToken: null },
  ]);
  assert.deepEqual(config.secrets, ["secret-value-1", "rft.seedseedseed"]);
  const custom = loadConfig({ ...BASE, TIKTOK_TIMEZONE: "America/Sao_Paulo", TIKTOK_PKCE: "true" });
  assert.equal(custom.timezone, "America/Sao_Paulo");
  assert.equal(custom.pkce, true);
});

test("the old TIKTOK_STATE_FILE is not supported: only TIKTOK_STATE_DIR counts", () => {
  const env = { ...BASE, TIKTOK_STATE_FILE: STATE_DIR };
  delete env.TIKTOK_STATE_DIR;
  assert.throws(() => loadConfig(env), /TIKTOK_STATE_DIR environment variable is required/);
  assert.equal(loadConfig(BASE).stateDir, STATE_DIR);
  assert.equal("legacyStateFile" in loadConfig(BASE), false);
});

test("loadConfig names the missing variable without echoing values", () => {
  for (const name of ["TIKTOK_CLIENT_KEY", "TIKTOK_CLIENT_SECRET", "TIKTOK_REDIRECT_URI", "TIKTOK_STATE_DIR"]) {
    const env = { ...BASE };
    delete env[name];
    assert.throws(() => loadConfig(env), new RegExp(name));
  }
  assert.throws(() => loadConfig({ ...BASE, TIKTOK_ACCOUNTS: "" }), /TIKTOK_ACCOUNTS is required/);
  assert.throws(() => loadConfig({}), /TIKTOK_CLIENT_KEY/);
});

test("loadConfig validates the redirect uri, the state path and the time zone", () => {
  for (const bad of ["http://example.net/", "not a url", "https://example.net/?a=1", "https://example.net/#frag"]) {
    assert.throws(() => loadConfig({ ...BASE, TIKTOK_REDIRECT_URI: bad }), /TIKTOK_REDIRECT_URI/);
  }
  assert.throws(() => loadConfig({ ...BASE, TIKTOK_STATE_DIR: "relative/state" }), /absolute/);
  assert.throws(() => loadConfig({ ...BASE, TIKTOK_TIMEZONE: "Nowhere/Land" }), /TIKTOK_TIMEZONE/);
  let message = "";
  try {
    loadConfig({ ...BASE, TIKTOK_REDIRECT_URI: "http://secret-host.test/" });
  } catch (error) {
    message = error.message;
  }
  assert.ok(!message.includes("secret-host"));
});

test("parseAccounts validates entries, duplicates and seed variable collisions", () => {
  assert.equal(parseAccounts("a:p", {})[0].seedRefreshToken, null);
  assert.equal(parseAccounts("my.acct:p", { TIKTOK_MY_ACCT_REFRESH_TOKEN: " rft.x1x1x1x1 " })[0].seedRefreshToken, "rft.x1x1x1x1");
  assert.equal(seedEnvName("ridge-line"), "TIKTOK_RIDGE_LINE_REFRESH_TOKEN");
  assert.throws(() => parseAccounts(undefined), /required/);
  assert.throws(() => parseAccounts("onlykey"), /expected accountKey:project/);
  assert.throws(() => parseAccounts("a:bad project"), /expected accountKey:project/);
  assert.throws(() => parseAccounts("..:p"), /expected accountKey:project/);
  assert.throws(() => parseAccounts("a:p,a:q"), /Duplicate account/);
  assert.throws(() => parseAccounts("a-b:p,a.b:q"), /same seed variable/);
});

test("parseEnvFile reads assignments, quotes, comments and export prefixes", () => {
  const env = parseEnvFile(
    ["# comment", "", "A=1", 'B="two words"', "C='single'", "export D=4", "E = spaced ", "not an assignment", "F=\"unterminated"].join("\r\n")
  );
  assert.deepEqual(env, { A: "1", B: "two words", C: "single", D: "4", E: "spaced", F: '"unterminated' });
});
