import { defaultSleep, parseRetryAfter, withRetry } from "./util.js";

export const BASE_URL = "https://open.tiktokapis.com";

const ALLOWED = new Set(["GET /v2/user/info/", "POST /v2/video/list/", "POST /v2/oauth/token/"]);
const RESOURCE_OF_PATH = { "/v2/user/info/": "user info", "/v2/video/list/": "video list", "/v2/oauth/token/": "oauth token" };
const CODE_SHAPE = /^[a-z_]{1,40}$/;

const EXPIRED_CODES = new Set(["invalid_grant", "access_token_invalid", "invalid_access_token", "refresh_token_invalid"]);
const SCOPE_CODES = new Set(["scope_not_authorized", "scope_permission_missed"]);

export class TiktokApiError extends Error {
  constructor(message, { status = null, code = null, retryable = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = "TiktokApiError";
    this.safe = true;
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

function rawCodeOf(payload) {
  if (payload === null || typeof payload !== "object") return null;
  const error = payload.error;
  if (typeof error === "string") return error;
  if (error !== null && typeof error === "object") return error.code ?? null;
  return error ?? null;
}

function validCode(raw) {
  return typeof raw === "string" && CODE_SHAPE.test(raw) ? raw : null;
}

function classOf(status, resource, ok) {
  if (ok) return `unexpected response (${resource})`;
  if (status === 400) return "bad request";
  if (status === 401) return "unauthorized";
  if (status === 403) return `permission denied (${resource})`;
  if (status === 404) return "not found";
  if (status === 429) return "rate limited";
  return `tiktok error ${status}`;
}

export function createClient({ secrets = [], fetchImpl = globalThis.fetch, baseUrl = BASE_URL, sleep = defaultSleep, timeoutMs = 30000 }) {
  async function send(method, path, { query, headers = {}, form, json } = {}) {
    if (!ALLOWED.has(`${method} ${path}`)) {
      throw new TiktokApiError(`Request ${method} ${path} is not allowed: this client only performs the documented read-only calls`);
    }
    const resource = RESOURCE_OF_PATH[path];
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
    } catch {
      throw new TiktokApiError("network error");
    }
    let payload = null;
    try {
      const text = await response.text();
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw new TiktokApiError("network error", { status: response.status });
      payload = null;
    }
    const raw = rawCodeOf(payload);
    const failed = !response.ok || (raw !== null && raw !== "ok");
    if (failed) {
      const status = response.status;
      throw new TiktokApiError(classOf(status, resource, response.ok), {
        status,
        code: validCode(raw),
        retryable: status === 429 || status >= 500,
        retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after")),
      });
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      throw new TiktokApiError(`unexpected response (${resource})`, { status: response.status });
    }
    return payload;
  }

  function request(method, path, { retry = true, ...options } = {}) {
    if (!retry) return send(method, path, options);
    return withRetry(() => send(method, path, options), { sleep });
  }

  return { request, secrets };
}
