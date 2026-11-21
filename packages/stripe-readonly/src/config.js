import { APP_ID_PATTERN } from "./schemas.js";
import { isValidTimeZone } from "./util.js";

export const DEFAULT_API_VERSION = "2025-02-24.acacia";

const ACCOUNT_KEY_PATTERN = /^[A-Za-z0-9_]+$/;
const PROJECT_PATTERN = /^[A-Za-z0-9_.-]+$/;
const API_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/;
const RESTRICTED_KEY_PATTERN = /^rk_(live|test)_[A-Za-z0-9]+$/;
const DOT_SEGMENTS = new Set([".", ".."]);

function isValidProject(value) {
  return PROJECT_PATTERN.test(value) && !DOT_SEGMENTS.has(value);
}

export function envName(key, suffix) {
  return `STRIPE_${key.toUpperCase()}_${suffix}`;
}

export function parseAccountKeys(value) {
  const keys = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (keys.length === 0) {
    throw new Error("STRIPE_ACCOUNTS is required: comma-separated list of account keys (for example vbss)");
  }
  const seen = new Set();
  for (const key of keys) {
    if (!ACCOUNT_KEY_PATTERN.test(key)) {
      throw new Error(`Invalid account key "${key}" in STRIPE_ACCOUNTS, use letters, digits and underscore`);
    }
    const normalized = key.toUpperCase();
    if (seen.has(normalized)) {
      throw new Error(`Duplicate account "${key}" in STRIPE_ACCOUNTS`);
    }
    seen.add(normalized);
  }
  return keys;
}

export function parseAppProjects(value) {
  const entries = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const mapping = {};
  for (const [index, entry] of entries.entries()) {
    const separator = entry.indexOf(":");
    const appId = separator === -1 ? entry : entry.slice(0, separator).trim();
    const project = separator === -1 ? "" : entry.slice(separator + 1).trim();
    if (!APP_ID_PATTERN.test(appId) || !isValidProject(project)) {
      throw new Error(`Invalid STRIPE_APP_PROJECTS entry #${index + 1}, expected appId:project (appId ${APP_ID_PATTERN}, project ${PROJECT_PATTERN})`);
    }
    if (Object.hasOwn(mapping, appId)) {
      throw new Error(`Duplicate app "${appId}" in STRIPE_APP_PROJECTS`);
    }
    mapping[appId] = project;
  }
  return mapping;
}

export function parseApiKey(key, raw) {
  const variable = envName(key, "API_KEY");
  const apiKey = String(raw ?? "").trim();
  if (!apiKey) {
    throw new Error(`${variable} environment variable is required (restricted read-only key, rk_live_ or rk_test_)`);
  }
  if (apiKey.startsWith("sk_")) {
    throw new Error(
      `${variable} is a secret key (sk_...), which can write to Stripe and is refused. ` +
        "Create a restricted key with Read-only permissions in Dashboard > Developers > API keys > Create restricted key (rk_live_ or rk_test_)"
    );
  }
  if (!RESTRICTED_KEY_PATTERN.test(apiKey)) {
    throw new Error(`${variable} must be a restricted key starting with rk_live_ or rk_test_`);
  }
  return { apiKey, mode: apiKey.startsWith("rk_live_") ? "live" : "test" };
}

export function loadConfig(env = process.env) {
  const keys = parseAccountKeys(env.STRIPE_ACCOUNTS);
  const accounts = keys.map((key) => {
    const { apiKey, mode } = parseApiKey(key, env[envName(key, "API_KEY")]);
    const label = (env[envName(key, "LABEL")] ?? "").trim() || key;
    const project = (env[envName(key, "PROJECT")] ?? "").trim() || null;
    if (project !== null && !isValidProject(project)) {
      throw new Error(`${envName(key, "PROJECT")} contains invalid characters`);
    }
    return { key, label, apiKey, mode, project };
  });
  const timeZone = (env.STRIPE_TIMEZONE ?? "").trim() || "UTC";
  if (!isValidTimeZone(timeZone)) {
    throw new Error(`STRIPE_TIMEZONE "${timeZone}" is not a valid IANA time zone`);
  }
  const apiVersion = (env.STRIPE_API_VERSION ?? "").trim() || DEFAULT_API_VERSION;
  if (!API_VERSION_PATTERN.test(apiVersion)) {
    throw new Error("STRIPE_API_VERSION must look like 2025-02-24.acacia");
  }
  return { accounts, appProjects: parseAppProjects(env.STRIPE_APP_PROJECTS), timeZone, apiVersion };
}
