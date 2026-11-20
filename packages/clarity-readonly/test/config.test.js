import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_DAILY_BUDGET, loadConfig, parseProjects, tokenVariable } from "../src/config.js";

const BASE = {
  CLARITY_PROJECTS: "indigo:proj-1,ridge-line:proj-2",
  CLARITY_INDIGO_TOKEN: "token-one-1234",
  CLARITY_RIDGE_LINE_TOKEN: "token-two-5678",
  CLARITY_STATE_DIR: "/state/clarity",
};

test("tokenVariable uppercases and maps hyphens", () => {
  assert.equal(tokenVariable("ridge-line"), "CLARITY_RIDGE_LINE_TOKEN");
});

test("parseProjects reads key:project pairs", () => {
  assert.deepEqual(parseProjects(" a:p1 , b:p2 "), [
    { key: "a", project: "p1" },
    { key: "b", project: "p2" },
  ]);
});

test("parseProjects rejects empty, malformed, dot and duplicate entries", () => {
  assert.throws(() => parseProjects(""), /CLARITY_PROJECTS is required/);
  assert.throws(() => parseProjects(undefined), /CLARITY_PROJECTS is required/);
  assert.throws(() => parseProjects("only-key"), /Invalid CLARITY_PROJECTS entry/);
  assert.throws(() => parseProjects("a:.."), /Invalid CLARITY_PROJECTS entry/);
  assert.throws(() => parseProjects("a b:p"), /Invalid CLARITY_PROJECTS entry/);
  assert.throws(() => parseProjects("a:p,a:q"), /Duplicate project "a"/);
  assert.throws(() => parseProjects("a-b:p,a_b:q"), /Duplicate project "a_b"/);
});

test("loadConfig returns projects with tokens, defaults and token list", () => {
  const config = loadConfig(BASE);
  assert.equal(config.projects.length, 2);
  assert.equal(config.projects[1].token, "token-two-5678");
  assert.equal(config.timezone, "UTC");
  assert.equal(config.dailyBudget, DEFAULT_DAILY_BUDGET);
  assert.deepEqual(config.tokens, ["token-one-1234", "token-two-5678"]);
});

test("loadConfig names every missing token variable without echoing values", () => {
  const env = { ...BASE, CLARITY_INDIGO_TOKEN: "", CLARITY_RIDGE_LINE_TOKEN: undefined };
  assert.throws(() => loadConfig(env), (error) => {
    assert.match(error.message, /CLARITY_INDIGO_TOKEN, CLARITY_RIDGE_LINE_TOKEN/);
    return true;
  });
});

test("loadConfig requires an absolute state directory", () => {
  const { CLARITY_STATE_DIR, ...withoutState } = BASE;
  assert.ok(CLARITY_STATE_DIR);
  assert.throws(() => loadConfig(withoutState), /CLARITY_STATE_DIR environment variable is required/);
  assert.throws(() => loadConfig({ ...BASE, CLARITY_STATE_DIR: "relative/state" }), /CLARITY_STATE_DIR must be an absolute path/);
  assert.equal(loadConfig(BASE).stateDir, "/state/clarity");
  assert.equal(loadConfig(BASE).legacyFile, null);
});

test("loadConfig accepts CLARITY_STATE_FILE for compatibility using <file>.d", () => {
  const { CLARITY_STATE_DIR, ...withoutState } = BASE;
  assert.ok(CLARITY_STATE_DIR);
  const config = loadConfig({ ...withoutState, CLARITY_STATE_FILE: "/state/clarity.json" });
  assert.equal(config.stateDir, "/state/clarity.json.d");
  assert.equal(config.legacyFile, "/state/clarity.json");
  assert.throws(() => loadConfig({ ...withoutState, CLARITY_STATE_FILE: "relative.json" }), /CLARITY_STATE_FILE must be an absolute path/);
  const both = loadConfig({ ...BASE, CLARITY_STATE_FILE: "/state/old.json" });
  assert.equal(both.stateDir, "/state/clarity");
  assert.equal(both.legacyFile, "/state/old.json");
});

test("loadConfig validates timezone and budget", () => {
  assert.equal(loadConfig({ ...BASE, CLARITY_TIMEZONE: "America/Sao_Paulo" }).timezone, "America/Sao_Paulo");
  assert.throws(() => loadConfig({ ...BASE, CLARITY_TIMEZONE: "Mars/Base" }), /not a valid IANA timezone/);
  assert.equal(loadConfig({ ...BASE, CLARITY_DAILY_BUDGET: "3" }).dailyBudget, 3);
  assert.throws(() => loadConfig({ ...BASE, CLARITY_DAILY_BUDGET: "0" }), /between 1 and 10/);
  assert.throws(() => loadConfig({ ...BASE, CLARITY_DAILY_BUDGET: "11" }), /between 1 and 10/);
  assert.throws(() => loadConfig({ ...BASE, CLARITY_DAILY_BUDGET: "2.5" }), /between 1 and 10/);
});
