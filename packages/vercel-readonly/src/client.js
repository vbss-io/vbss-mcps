import { defaultSleep, messageOf, parseRetryAfter, redact, withRetry } from "./util.js";

export const BASE_URL = "https://api.vercel.com";

export class VercelApiError extends Error {
  constructor(message, { status = null, code = null, invalidToken = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = "VercelApiError";
    this.status = status;
    this.code = code;
    this.invalidToken = invalidToken;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isAuthError(error) {
  return error?.status === 401 || error?.status === 403;
}

export function isExpiredCredential(error) {
  return isAuthError(error) && (error.invalidToken === true || /expired/i.test(error.message));
}

function retryDelay(headers) {
  const direct = parseRetryAfter(headers?.get?.("retry-after"));
  if (direct !== null) return direct;
  const reset = Number(headers?.get?.("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - Date.now());
  return null;
}

export function createClient({ token, teamId = null, fetchImpl = globalThis.fetch, baseUrl = BASE_URL, sleep = defaultSleep, timeoutMs = 30000 }) {
  const secrets = [token];

  async function send(method, path, { query } = {}) {
    if (method !== "GET") {
      throw new VercelApiError(`Method ${method} ${path} is not allowed: this client is read-only`);
    }
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    if (teamId !== null) url.searchParams.set("teamId", teamId);
    const init = {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    };
    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      throw new VercelApiError(`request failed: ${messageOf(error, secrets)}`);
    }
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const detail = payload?.error?.message ?? (response.statusText || "request failed");
      throw new VercelApiError(`HTTP ${response.status}: ${redact(detail, secrets)}`, {
        status: response.status,
        code: payload?.error?.code ?? null,
        invalidToken: payload?.error?.invalidToken === true,
        retryAfterMs: retryDelay(response.headers),
      });
    }
    if (payload === null) {
      throw new VercelApiError("response was not valid JSON", { status: response.status });
    }
    return payload;
  }

  function get(path, query) {
    return withRetry(() => send("GET", path, { query }), { sleep });
  }

  return { get, request: send };
}
