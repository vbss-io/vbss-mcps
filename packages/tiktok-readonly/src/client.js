import { defaultSleep, messageOf, parseRetryAfter, redact, withRetry } from "./util.js";

export const BASE_URL = "https://open.tiktokapis.com";

const ALLOWED = new Set(["GET /v2/user/info/", "POST /v2/video/list/", "POST /v2/oauth/token/"]);

const EXPIRED_CODES = new Set(["invalid_grant", "access_token_invalid", "invalid_access_token", "refresh_token_invalid"]);
const SCOPE_CODES = new Set(["scope_not_authorized", "scope_permission_missed"]);

export class TiktokApiError extends Error {
  constructor(message, { status = null, code = null, retryable = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = "TiktokApiError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isExpiredCredential(error) {
  return error?.status === 401 || EXPIRED_CODES.has(error?.code);
}

export function isScopeError(error) {
  return SCOPE_CODES.has(error?.code);
}

function errorCodeOf(payload) {
  if (typeof payload?.error === "string") return payload.error;
  return payload?.error?.code ?? null;
}

function errorDetailOf(payload, fallback) {
  const detail = payload?.error_description ?? payload?.error?.message ?? errorCodeOf(payload) ?? fallback;
  return String(detail || fallback);
}

export function createClient({ secrets = [], fetchImpl = globalThis.fetch, baseUrl = BASE_URL, sleep = defaultSleep, timeoutMs = 30000 }) {
  async function send(method, path, { query, headers = {}, form, json, secrets: extraSecrets = [] } = {}) {
    if (!ALLOWED.has(`${method} ${path}`)) {
      throw new TiktokApiError(`Request ${method} ${path} is not allowed: this client only performs the documented read-only calls`);
    }
    const known = [...secrets, ...extraSecrets];
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    const init = {
      method,
      headers: { Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (form !== undefined) {
      init.headers["Content-Type"] = "application/x-www-form-urlencoded";
      init.body = new URLSearchParams(form).toString();
    } else if (json !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(json);
    }
    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      throw new TiktokApiError(`request failed: ${messageOf(error, known)}`);
    }
    let payload = null;
    try {
      const text = await response.text();
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      if (error instanceof SyntaxError) {
        payload = null;
      } else {
        throw new TiktokApiError(`failed to read response: ${messageOf(error, known)}`, { status: response.status });
      }
    }
    const code = errorCodeOf(payload);
    if (!response.ok || (code !== null && code !== "ok")) {
      const status = response.status;
      throw new TiktokApiError(`HTTP ${status}: ${redact(errorDetailOf(payload, response.statusText || "request failed"), known)}`, {
        status,
        code,
        retryable: status === 429 || status >= 500,
        retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after")),
      });
    }
    if (payload === null) {
      throw new TiktokApiError("response was not valid JSON", { status: response.status });
    }
    return payload;
  }

  function request(method, path, { retry = true, ...options } = {}) {
    if (!retry) return send(method, path, options);
    return withRetry(() => send(method, path, options), { sleep });
  }

  return { request, secrets };
}
