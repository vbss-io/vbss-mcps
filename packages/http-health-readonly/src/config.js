import path from "node:path";
import { validateTimezone } from "./util.js";

const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const PROJECT_PATTERN = /^[A-Za-z0-9_.-]+$/;
const DOT_SEGMENTS = new Set([".", ".."]);

export const DEFAULT_TIMEOUT_MS = 10000;
export const MIN_TIMEOUT_MS = 500;
export const MAX_TIMEOUT_MS = 60000;
export const MAX_TARGETS = 50;
export const DEFAULT_EXPECT_STATUS = 200;

function parseUrl(raw, label) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`HEALTH_TARGETS ${label}: url is not a valid absolute URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`HEALTH_TARGETS ${label}: only https urls are accepted`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`HEALTH_TARGETS ${label}: urls must not carry credentials`);
  }
  parsed.hash = "";
  return parsed.href;
}

function parseExpectStatus(raw, label) {
  if (raw === "") return DEFAULT_EXPECT_STATUS;
  const status = Number(raw);
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new Error(`HEALTH_TARGETS ${label}: expectStatus must be an integer between 100 and 599`);
  }
  return status;
}

function parseBodyRegex(raw, label) {
  if (raw === "") return { bodyRegex: null, bodyRegexSource: null };
  try {
    return { bodyRegex: new RegExp(raw), bodyRegexSource: raw };
  } catch {
    throw new Error(`HEALTH_TARGETS ${label}: expectBodyRegex is not a valid regular expression`);
  }
}

export function parseTargets(value) {
  const entries = String(value ?? "")
    .split(";")
    .map((item) => item.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error("HEALTH_TARGETS is required: name|url|project[|expectStatus][|expectBodyRegex] entries separated by ;");
  }
  if (entries.length > MAX_TARGETS) {
    throw new Error(`HEALTH_TARGETS accepts at most ${MAX_TARGETS} targets`);
  }
  const targets = [];
  const seen = new Set();
  entries.forEach((entry, index) => {
    const label = `entry ${index + 1}`;
    const [name = "", url = "", project = "", status = "", ...rest] = entry.split("|").map((part) => part.trim());
    if (url === "" || project === "") {
      throw new Error(`HEALTH_TARGETS ${label}: expected name|url|project[|expectStatus][|expectBodyRegex]`);
    }
    if (!NAME_PATTERN.test(name)) {
      throw new Error(`HEALTH_TARGETS ${label}: name must match ${NAME_PATTERN}`);
    }
    if (!PROJECT_PATTERN.test(project) || DOT_SEGMENTS.has(project)) {
      throw new Error(`HEALTH_TARGETS ${label}: project must match ${PROJECT_PATTERN}`);
    }
    if (seen.has(name)) {
      throw new Error(`HEALTH_TARGETS ${label}: duplicate target name "${name}"`);
    }
    seen.add(name);
    targets.push({
      name,
      url: parseUrl(url, label),
      project,
      expectStatus: parseExpectStatus(status, label),
      ...parseBodyRegex(rest.join("|"), label),
    });
  });
  return targets;
}

function parseTimeout(value) {
  const text = String(value ?? "").trim();
  if (text === "") return DEFAULT_TIMEOUT_MS;
  const timeout = Number(text);
  if (!Number.isInteger(timeout) || timeout < MIN_TIMEOUT_MS || timeout > MAX_TIMEOUT_MS) {
    throw new Error(`HEALTH_TIMEOUT_MS must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
  }
  return timeout;
}

export function loadConfig(env = process.env) {
  const targets = parseTargets(env.HEALTH_TARGETS);
  const stateDir = (env.HEALTH_STATE_DIR ?? "").trim();
  if (!stateDir) {
    throw new Error("HEALTH_STATE_DIR environment variable is required (absolute path of the state directory)");
  }
  if (!path.isAbsolute(stateDir)) {
    throw new Error("HEALTH_STATE_DIR must be an absolute path");
  }
  const timezone = (env.HEALTH_TIMEZONE ?? "").trim() || "UTC";
  if (!validateTimezone(timezone)) {
    throw new Error(`HEALTH_TIMEZONE "${timezone}" is not a valid IANA timezone`);
  }
  return { targets, stateDir, timezone, timeoutMs: parseTimeout(env.HEALTH_TIMEOUT_MS) };
}
