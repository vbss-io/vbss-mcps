import path from "node:path";
import { validateTimezone } from "./util.js";

const KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const PROJECT_PATTERN = /^[A-Za-z0-9_.-]+$/;
const API_VERSION_PATTERN = /^v\d{1,3}\.\d$/;
const DOT_SEGMENTS = new Set([".", ".."]);

export const DEFAULT_API_VERSION = "v27.0";

export function tokenEnvName(key) {
  return `INSTAGRAM_${key.toUpperCase().replace(/-/g, "_")}_TOKEN`;
}

export function parseAccounts(value) {
  const entries = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error("INSTAGRAM_ACCOUNTS is required: comma-separated list of key:project");
  }
  const accounts = [];
  const seenKeys = new Set();
  const seenEnv = new Set();
  for (const entry of entries) {
    const separator = entry.indexOf(":");
    const key = separator === -1 ? entry : entry.slice(0, separator).trim();
    const project = separator === -1 ? "" : entry.slice(separator + 1).trim();
    if (!KEY_PATTERN.test(key) || !PROJECT_PATTERN.test(project) || DOT_SEGMENTS.has(project)) {
      throw new Error(`Invalid INSTAGRAM_ACCOUNTS entry "${entry}", expected key:project`);
    }
    const envName = tokenEnvName(key);
    if (seenKeys.has(key) || seenEnv.has(envName)) {
      throw new Error(`Duplicate account "${key}" in INSTAGRAM_ACCOUNTS`);
    }
    seenKeys.add(key);
    seenEnv.add(envName);
    accounts.push({ key, project, envName });
  }
  return accounts;
}

export function loadConfig(env = process.env) {
  const accounts = parseAccounts(env.INSTAGRAM_ACCOUNTS).map((account) => {
    const seedToken = (env[account.envName] ?? "").trim();
    if (!seedToken) {
      throw new Error(`${account.envName} environment variable is required (long-lived token of account "${account.key}")`);
    }
    const force = (env[`${account.envName}_FORCE`] ?? "").trim().toLowerCase();
    return { ...account, seedToken, forceSeed: force === "1" || force === "true" };
  });
  const stateFile = (env.INSTAGRAM_STATE_FILE ?? "").trim();
  if (!stateFile) {
    throw new Error("INSTAGRAM_STATE_FILE environment variable is required (absolute path of the state file)");
  }
  if (!path.isAbsolute(stateFile)) {
    throw new Error("INSTAGRAM_STATE_FILE must be an absolute path");
  }
  const timezone = validateTimezone((env.INSTAGRAM_TIMEZONE ?? "").trim() || "UTC");
  const apiVersion = (env.INSTAGRAM_API_VERSION ?? "").trim() || DEFAULT_API_VERSION;
  if (!API_VERSION_PATTERN.test(apiVersion)) {
    throw new Error("INSTAGRAM_API_VERSION must look like v27.0");
  }
  return { accounts, stateFile, timezone, apiVersion };
}
