import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_TIMEOUT_MS, loadConfig, MAX_TARGETS, parseTargets } from "../src/config.js";

const ABS = process.platform === "win32" ? "C:\\state\\health" : "/state/health";

test("parses name|url|project with defaults", () => {
  const [target] = parseTargets("api|https://api.example.test/status|proj-a");
  assert.deepEqual(target, {
    name: "api",
    url: "https://api.example.test/status",
    project: "proj-a",
    expectStatus: 200,
    bodyRegex: null,
    bodyRegexSource: null,
  });
});

test("parses expectStatus, an empty status with a regex, and a regex that contains the separator", () => {
  const targets = parseTargets(
    "a|https://a.example.test/|p1|204; b|https://b.example.test/x?k=v#frag|p2||ok|up; c|https://c.example.test/|p3|301|^moved$;"
  );
  assert.equal(targets[0].expectStatus, 204);
  assert.equal(targets[1].expectStatus, 200);
  assert.equal(targets[1].bodyRegexSource, "ok|up");
  assert.ok(targets[1].bodyRegex.test("up"));
  assert.equal(targets[1].url, "https://b.example.test/x?k=v");
  assert.equal(targets[2].expectStatus, 301);
  assert.equal(targets.length, 3);
});

test("rejects empty, malformed and unsafe entries without echoing the url", () => {
  const secretUrl = "https://user:topsecret@api.example.test/";
  assert.throws(() => parseTargets(""), /HEALTH_TARGETS is required/);
  assert.throws(() => parseTargets(undefined), /HEALTH_TARGETS is required/);
  assert.throws(() => parseTargets("only|two"), /entry 1: expected name\|url\|project/);
  assert.throws(() => parseTargets("bad name|https://a.example.test/|p"), /name must match/);
  assert.throws(() => parseTargets("a|https://a.example.test/|.."), /project must match/);
  assert.throws(() => parseTargets("a|https://a.example.test/|bad project"), /project must match/);
  assert.throws(() => parseTargets("a|http://a.example.test/|p"), /only https/);
  assert.throws(() => parseTargets("a|not a url|p"), /not a valid absolute URL/);
  assert.throws(() => parseTargets("a|ftp://a.example.test/|p"), /only https/);
  assert.throws(() => parseTargets("a|https://a.example.test/|p|99"), /expectStatus/);
  assert.throws(() => parseTargets("a|https://a.example.test/|p|abc"), /expectStatus/);
  assert.throws(() => parseTargets("a|https://a.example.test/|p|200|(unclosed"), /not a valid regular expression/);
  assert.throws(() => parseTargets("a|https://a.example.test/|p;a|https://b.example.test/|q"), /duplicate target name "a"/);
  try {
    parseTargets(`a|${secretUrl}|p`);
    assert.fail("must throw");
  } catch (error) {
    assert.match(error.message, /must not carry credentials/);
    assert.ok(!error.message.includes("topsecret"));
  }
  const many = Array.from({ length: MAX_TARGETS + 1 }, (_, index) => `t${index}|https://a.example.test/|p`).join(";");
  assert.throws(() => parseTargets(many), /at most/);
});

test("loadConfig validates the state dir, timezone and timeout", () => {
  const base = { HEALTH_TARGETS: "a|https://a.example.test/|p", HEALTH_STATE_DIR: ABS };
  const config = loadConfig(base);
  assert.equal(config.timezone, "UTC");
  assert.equal(config.timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(config.stateDir, ABS);
  assert.equal(loadConfig({ ...base, HEALTH_TIMEZONE: "America/Sao_Paulo", HEALTH_TIMEOUT_MS: "2500" }).timeoutMs, 2500);
  assert.throws(() => loadConfig({ ...base, HEALTH_STATE_DIR: "" }), /HEALTH_STATE_DIR environment variable is required/);
  assert.throws(() => loadConfig({ ...base, HEALTH_STATE_DIR: "relative/dir" }), /must be an absolute path/);
  assert.throws(() => loadConfig({ ...base, HEALTH_TIMEZONE: "Mars/Olympus" }), /not a valid IANA timezone/);
  assert.throws(() => loadConfig({ ...base, HEALTH_TIMEOUT_MS: "10" }), /HEALTH_TIMEOUT_MS/);
  assert.throws(() => loadConfig({ ...base, HEALTH_TIMEOUT_MS: "abc" }), /HEALTH_TIMEOUT_MS/);
  assert.throws(() => loadConfig({ HEALTH_STATE_DIR: ABS }), /HEALTH_TARGETS is required/);
  assert.throws(() => loadConfig(), /HEALTH_TARGETS is required/);
});
