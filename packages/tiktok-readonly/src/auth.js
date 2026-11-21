#!/usr/bin/env node
import { createHash, randomBytes as nodeRandomBytes } from "node:crypto";
import { promises as nodeFs, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { createClient } from "./client.js";
import { loadConfig, parseEnvFile } from "./config.js";
import { createStore } from "./store.js";
import { exchangeAuthorizationCode, SCOPES, tokenRecord } from "./tiktok.js";
import { createTokenManager } from "./token.js";
import { SafeError, messageOf } from "./util.js";

export const AUTHORIZE_URL = "https://www.tiktok.com/v2/auth/authorize/";
const USAGE = "usage: node src/auth.js <accountKey> [--env-file <path>] [--pkce]";

export function parseArgs(argv) {
  const positional = [];
  let envFile = null;
  let pkce = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--env-file") {
      envFile = argv[index + 1];
      index += 1;
      if (!envFile || envFile.startsWith("--")) throw new SafeError(`--env-file needs a path; ${USAGE}`);
    } else if (arg.startsWith("--env-file=")) {
      envFile = arg.slice("--env-file=".length);
      if (envFile === "") throw new SafeError(`--env-file needs a path; ${USAGE}`);
    } else if (arg === "--pkce") {
      pkce = true;
    } else if (arg.startsWith("--")) {
      throw new SafeError(`unknown option ${arg}; ${USAGE}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) throw new SafeError(USAGE);
  return { accountKey: positional[0], envFile, pkce };
}

export function buildAuthorizeUrl(config, { state, codeChallenge = null }) {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("client_key", config.clientKey);
  url.searchParams.set("scope", SCOPES.join(","));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("state", state);
  if (codeChallenge !== null) {
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  return url.toString();
}

export function parseCallback(input, expectedState) {
  const text = String(input ?? "").trim();
  if (text === "") throw new SafeError("nothing was pasted");
  let params = null;
  if (/^https?:\/\//i.test(text)) {
    try {
      params = new URL(text).searchParams;
    } catch {
      throw new SafeError("the pasted text is not a valid URL");
    }
  } else if (/(^|[?&])code=/.test(text)) {
    params = new URLSearchParams(text.replace(/^\?/, ""));
  }
  if (params === null) {
    try {
      return { code: text.includes("%") ? decodeURIComponent(text) : text, stateChecked: false };
    } catch {
      throw new SafeError("the pasted code is not valid percent-encoding");
    }
  }
  const denied = params.get("error");
  if (denied) {
    throw new SafeError(/^[a-z_]{1,40}$/.test(denied) ? `authorization was not granted: ${denied}` : "authorization was not granted");
  }
  if (params.get("state") !== expectedState) {
    throw new SafeError("state mismatch: the pasted URL does not belong to this authorization, refusing the code");
  }
  const code = params.get("code");
  if (!code) throw new SafeError("the pasted URL has no code parameter");
  return { code, stateChecked: true };
}

async function askForCallback(question) {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await readline.question(question);
  } finally {
    readline.close();
  }
}

export async function runAuth({
  argv,
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => new Date(),
  readFile = (path) => nodeFs.readFile(path, "utf8"),
  fs,
  randomBytes = nodeRandomBytes,
  prompt = askForCallback,
  print = (line) => console.log(line),
  sleep,
}) {
  let secrets = [];
  try {
    const args = parseArgs(argv);
    let fileText = "";
    if (args.envFile) {
      try {
        fileText = await readFile(args.envFile);
      } catch {
        throw new SafeError("the env file could not be read");
      }
    }
    const fileEnv = args.envFile ? parseEnvFile(fileText) : {};
    const config = loadConfig({ ...fileEnv, ...env });
    secrets = config.secrets;
    const account = config.accounts.find((item) => item.key === args.accountKey);
    if (!account) {
      throw new SafeError(`account "${args.accountKey}" is not configured. Configured: ${config.accounts.map((item) => item.key).join(", ")}`);
    }
    const state = randomBytes(16).toString("hex");
    const usePkce = args.pkce || config.pkce;
    const codeVerifier = usePkce ? randomBytes(48).toString("base64url") : null;
    const codeChallenge = usePkce ? createHash("sha256").update(codeVerifier).digest("hex") : null;
    print(`Authorizing account ${account.key} (project ${account.project}).`);
    print("Open this URL in a browser logged in to that TikTok account and approve the access:");
    print(buildAuthorizeUrl(config, { state, codeChallenge }));
    print(`TikTok then redirects to ${config.redirectUri}; the page may not exist, that is fine: copy the full address from the address bar.`);
    const pasted = await prompt("Paste the full redirected URL (or just the code): ");
    const { code, stateChecked } = parseCallback(pasted, state);
    if (!stateChecked) print("Warning: only a code was pasted, so the state could not be checked.");
    const client = createClient({ secrets: config.secrets, fetchImpl, sleep });
    const response = await exchangeAuthorizationCode(client, config, { code, codeVerifier });
    const record = tokenRecord(response, now().getTime());
    const store = createStore({ dir: config.stateDir, ...(fs ? { fs } : {}), ...(sleep ? { sleep } : {}), now: () => now().getTime() });
    const tokens = createTokenManager({ store, client, config, now });
    await tokens.saveAuthorization(account, response);
    const granted = (record.scope ?? "").split(",").filter(Boolean);
    const missing = SCOPES.filter((scope) => !granted.includes(scope));
    print(`Credentials saved for ${account.key} in the state directory.`);
    print(`Access token expires at ${record.accessExpiresAt}; refresh token expires at ${record.refreshExpiresAt ?? "an unknown time"}.`);
    print(`Granted scopes: ${granted.join(", ") || "none reported"}.`);
    if (response.scope_unrecognized > 0) {
      print(`${response.scope_unrecognized} unrecognized scopes were reported and not shown.`);
    }
    if (missing.length > 0) {
      print(`Warning: missing scopes ${missing.join(", ")}; run the helper again and approve every scope.`);
    }
    return 0;
  } catch (error) {
    print(`Error: ${messageOf(error, secrets)}`);
    return 1;
  }
}

export function isMain(metaUrl, entry, resolve = realpathSync.native) {
  if (!entry) return false;
  try {
    return resolve(fileURLToPath(metaUrl)) === resolve(entry);
  } catch {
    return false;
  }
}

if (isMain(import.meta.url, process.argv[1])) {
  process.exitCode = await runAuth({ argv: process.argv.slice(2) });
}
