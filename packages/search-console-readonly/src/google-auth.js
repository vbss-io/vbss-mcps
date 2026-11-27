import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { currentScope, detached, raceAbort, TimeBudgetError } from "./deadline.js";
import { fetchWithRetry, defaultSleep, parseJsonSafe, readText } from "./http.js";
import { redactSecrets } from "./util.js";

export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const ASSERTION_LIFETIME_SECONDS = 3600;
const EXPIRY_SKEW_MS = 60000;
const DEFAULT_EXPIRES_IN_SECONDS = 3600;
const TOKEN_TIMEOUT_MS = 30000;
const PEM_HEADER = "-----BEGIN";

export class GoogleAuthError extends Error {
  constructor(message, { status = null, code = null } = {}) {
    super(message);
    this.name = "GoogleAuthError";
    this.status = status;
    this.code = code;
  }
}

export function loadServiceAccount(credentialsPath, { readFile = readFileSync } = {}) {
  if (!credentialsPath) {
    throw new Error("GOOGLE_APPLICATION_CREDENTIALS is required: path to a service account JSON file");
  }
  let raw;
  try {
    raw = readFile(credentialsPath, "utf8");
  } catch (error) {
    throw new Error(`Cannot read the service account file at ${credentialsPath} (${error?.code ?? "read error"})`);
  }
  let account;
  try {
    account = JSON.parse(raw);
  } catch {
    throw new Error(`The service account file at ${credentialsPath} is not valid JSON`);
  }
  if (!account || typeof account !== "object" || account.type !== "service_account") {
    throw new Error(`The file at ${credentialsPath} is not a service account key (type must be "service_account")`);
  }
  if (typeof account.client_email !== "string" || !account.client_email.includes("@")) {
    throw new Error("The service account file has no valid client_email");
  }
  if (typeof account.private_key !== "string" || !account.private_key.includes(PEM_HEADER)) {
    throw new Error("The service account file has no PEM private_key");
  }
  return { client_email: account.client_email, private_key: account.private_key };
}

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

export function buildAssertion({ email, key, scope, issuedAt }) {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: email,
      scope,
      aud: TOKEN_URL,
      iat: issuedAt,
      exp: issuedAt + ASSERTION_LIFETIME_SECONDS,
    })
  );
  const signingInput = `${header}.${claims}`;
  const signature = sign("RSA-SHA256", Buffer.from(signingInput), key).toString("base64url");
  return `${signingInput}.${signature}`;
}

export function createTokenProvider({
  credentialsPath,
  scope,
  fetchImpl,
  now = () => new Date(),
  sleep = defaultSleep,
  readFile = readFileSync,
  timeoutMs = TOKEN_TIMEOUT_MS,
}) {
  const account = loadServiceAccount(credentialsPath, { readFile });
  let key;
  try {
    key = createPrivateKey(account.private_key);
  } catch {
    throw new Error("The service account private_key is not a valid PEM private key");
  }
  let cached = null;
  let pending = null;
  let lastAssertion = null;

  function redact(text) {
    return redactSecrets(text, [account.private_key, lastAssertion, cached?.token]);
  }

  async function exchange() {
    const issuedAt = Math.floor(now().getTime() / 1000);
    lastAssertion = buildAssertion({ email: account.client_email, key, scope, issuedAt });
    let response;
    try {
      response = await fetchWithRetry(
        fetchImpl,
        TOKEN_URL,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion: lastAssertion }).toString(),
          signal: AbortSignal.timeout(timeoutMs),
        },
        { sleep, now: () => now().getTime() }
      );
    } catch (error) {
      if (error instanceof TimeBudgetError) throw error;
      throw new GoogleAuthError("Token exchange network error");
    }
    const data = parseJsonSafe(await readText(response));
    if (!response.ok) {
      const code = /^[a-z][a-z_]{1,39}$/.test(data?.error ?? "") ? data.error : null;
      throw new GoogleAuthError(`Token exchange failed (HTTP ${response.status}${code ? `, ${code}` : ""})`, {
        status: response.status,
        code,
      });
    }
    if (typeof data?.access_token !== "string" || data.access_token === "") {
      throw new GoogleAuthError("Token exchange returned no access_token", { status: response.status });
    }
    const expiresIn = Number(data.expires_in);
    const lifetimeMs = (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_SECONDS) * 1000;
    cached = { token: data.access_token, expiresAt: now().getTime() + lifetimeMs };
    return cached.token;
  }

  async function getToken() {
    if (cached && now().getTime() < cached.expiresAt - EXPIRY_SKEW_MS) return cached.token;
    if (!pending) {
      pending = detached(exchange).finally(() => {
        pending = null;
      });
    }
    return raceAbort(pending, currentScope()?.signal);
  }

  function invalidate() {
    cached = null;
  }

  return { email: account.client_email, scope, getToken, invalidate, redact };
}
