import { isAbsolute } from "node:path";
import { TokenString } from "./schemas.js";
import { SafeError, validateTimeZone } from "./util.js";

const KEY_PATTERN = /^[A-Za-z0-9_.-]+$/;
const DOT_SEGMENTS = new Set([".", ".."]);

function isValidKey(value) {
  return KEY_PATTERN.test(value) && !DOT_SEGMENTS.has(value);
}

export function seedEnvName(key) {
  return `TIKTOK_${key.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_REFRESH_TOKEN`;
}

export function parseAccounts(value, env = {}) {
  const entries = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new SafeError("TIKTOK_ACCOUNTS is required: comma-separated list of accountKey:project");
  }
  const accounts = [];
  const seenKeys = new Set();
  const seenEnvNames = new Set();
  for (const entry of entries) {
    const separator = entry.indexOf(":");
    const key = separator === -1 ? entry : entry.slice(0, separator).trim();
    const project = separator === -1 ? "" : entry.slice(separator + 1).trim();
    if (!isValidKey(key) || !isValidKey(project)) {
      throw new SafeError(`Invalid TIKTOK_ACCOUNTS entry "${entry}", expected accountKey:project`);
    }
    if (seenKeys.has(key)) {
      throw new SafeError(`Duplicate account "${key}" in TIKTOK_ACCOUNTS`);
    }
    const envName = seedEnvName(key);
    if (seenEnvNames.has(envName)) {
      throw new SafeError(`Accounts in TIKTOK_ACCOUNTS map to the same seed variable ${envName}`);
    }
    seenKeys.add(key);
    seenEnvNames.add(envName);
    const seed = (env[envName] ?? "").trim();
    const usable = seed !== "" && TokenString.safeParse(seed).success;
    accounts.push({ key, project, seedRefreshToken: usable ? seed : null, ...(seed !== "" && !usable ? { seedInvalid: true } : {}) });
  }
  return accounts;
}

function required(env, name) {
  const value = (env[name] ?? "").trim();
  if (!value) {
    throw new SafeError(`${name} environment variable is required`);
  }
  return value;
}

function parseRedirectUri(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new SafeError("TIKTOK_REDIRECT_URI must be an absolute https URL");
  }
  if (url.protocol !== "https:" || value.includes("?") || value.includes("#")) {
    throw new SafeError("TIKTOK_REDIRECT_URI must be an https URL without query string or fragment");
  }
  return value;
}

function parseFlag(value) {
  return ["1", "true", "yes"].includes(String(value ?? "").trim().toLowerCase());
}

export function loadConfig(env = process.env) {
  const clientKey = required(env, "TIKTOK_CLIENT_KEY");
  const clientSecret = required(env, "TIKTOK_CLIENT_SECRET");
  const redirectUri = parseRedirectUri(required(env, "TIKTOK_REDIRECT_URI"));
  const accounts = parseAccounts(env.TIKTOK_ACCOUNTS, env);
  const stateDir = required(env, "TIKTOK_STATE_DIR");
  if (!isAbsolute(stateDir)) {
    throw new SafeError("TIKTOK_STATE_DIR must be an absolute path");
  }
  const timezone = validateTimeZone((env.TIKTOK_TIMEZONE ?? "").trim() || "UTC");
  const seeds = accounts.map((account) => (env[seedEnvName(account.key)] ?? "").trim()).filter(Boolean);
  const secrets = [clientSecret, ...seeds];
  return {
    clientKey,
    clientSecret,
    redirectUri,
    accounts,
    stateDir,
    timezone,
    pkce: parseFlag(env.TIKTOK_PKCE),
    secrets,
  };
}

const ENV_LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
const QUOTES = new Set(["\"", "'"]);

export function parseEnvFile(text) {
  const env = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = ENV_LINE.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (value.length >= 2 && QUOTES.has(value[0]) && value.endsWith(value[0])) {
      value = value.slice(1, -1);
    }
    env[match[1]] = value;
  }
  return env;
}
