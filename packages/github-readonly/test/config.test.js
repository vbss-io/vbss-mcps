import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig, parseRepos } from "../src/config.js";

test("parseRepos parses owner/repo:project entries", () => {
  assert.deepEqual(parseRepos("acme/web:alpha, acme/api:beta"), [
    { key: "acme/web", owner: "acme", name: "web", project: "alpha" },
    { key: "acme/api", owner: "acme", name: "api", project: "beta" },
  ]);
});

test("parseRepos rejects missing, malformed and duplicated entries", () => {
  assert.throws(() => parseRepos(""), /GITHUB_REPOS is required/);
  assert.throws(() => parseRepos(undefined), /GITHUB_REPOS is required/);
  assert.throws(() => parseRepos("acme/web"), /Invalid GITHUB_REPOS entry/);
  assert.throws(() => parseRepos("web:alpha"), /Invalid GITHUB_REPOS entry/);
  assert.throws(() => parseRepos("acme/web/x:alpha"), /Invalid GITHUB_REPOS entry/);
  assert.throws(() => parseRepos("acme/..:alpha"), /Invalid GITHUB_REPOS entry/);
  assert.throws(() => parseRepos("acme/web:a b"), /Invalid GITHUB_REPOS entry/);
  assert.throws(() => parseRepos("acme/web:alpha,ACME/Web:beta"), /Duplicate repository/);
});

test("loadConfig requires a token and valid options without echoing values", () => {
  const base = { GITHUB_TOKEN: "github_pat_secretvalue", GITHUB_REPOS: "acme/web:alpha" };
  assert.throws(() => loadConfig({ GITHUB_REPOS: "acme/web:alpha" }), /GITHUB_TOKEN/);
  assert.throws(() => loadConfig({ ...base, GITHUB_TIMEZONE: "Nope/Zone" }), /GITHUB_TIMEZONE/);
  assert.throws(() => loadConfig({ ...base, GITHUB_OWNER: "a/b" }), /GITHUB_OWNER contains invalid/);
  assert.throws(() => loadConfig({ ...base, GITHUB_ACCOUNT_PROJECT: "a b", GITHUB_OWNER: "acme" }), /GITHUB_ACCOUNT_PROJECT contains invalid/);
  assert.throws(() => loadConfig({ ...base, GITHUB_ACCOUNT_PROJECT: "alpha" }), /requires GITHUB_OWNER/);
  assert.throws(() => loadConfig({ GITHUB_TOKEN: "github_pat_secretvalue" }), (error) => !error.message.includes("secretvalue"));
});

test("loadConfig defaults to UTC and no billing", () => {
  const config = loadConfig({ GITHUB_TOKEN: " tok ", GITHUB_REPOS: "acme/web:alpha" });
  assert.equal(config.token, "tok");
  assert.equal(config.timeZone, "UTC");
  assert.equal(config.owner, null);
  assert.equal(config.accountProject, null);
  const full = loadConfig({
    GITHUB_TOKEN: "tok",
    GITHUB_REPOS: "acme/web:alpha",
    GITHUB_TIMEZONE: "America/Sao_Paulo",
    GITHUB_OWNER: "acme",
    GITHUB_ACCOUNT_PROJECT: "vbss",
  });
  assert.equal(full.timeZone, "America/Sao_Paulo");
  assert.equal(full.owner, "acme");
  assert.equal(full.accountProject, "vbss");
});
