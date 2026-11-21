import { defaultSleep, OwnError, parseRetryAfter, redact, withRetry } from "./util.js";

export const BASE_URL = "https://graph.instagram.com";

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);
const EXPIRED_TOKEN_CODE = 190;
const PERMISSION_CODES = new Set([10]);

export class InstagramApiError extends OwnError {
  constructor(message, { status = null, code = null, expiredToken = false, retryable = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = "InstagramApiError";
    this.status = status;
    this.code = code;
    this.expiredToken = expiredToken;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

function errorClass(status, code, resource, expired) {
  if (expired) return "unauthorized";
  if (status === 429 || RATE_LIMIT_CODES.has(code)) return "rate limited";
  if (status === 403 || PERMISSION_CODES.has(code) || (code !== null && code >= 200 && code <= 299)) return `permission denied (${resource})`;
  if (status === 404) return "not found";
  if (status === 400) return "bad request";
  return `instagram error ${status}`;
}

export function isExpiredCredential(error) {
  return error?.expiredToken === true;
}

function hasDotSegment(path) {
  return path.split("/").some((segment) => {
    try {
      const decoded = decodeURIComponent(segment);
      return decoded === "." || decoded === "..";
    } catch {
      return true;
    }
  });
}

export function createClient({ fetchImpl = globalThis.fetch, baseUrl = BASE_URL, version, sleep = defaultSleep, timeoutMs = 30000 }) {
  const secrets = new Set();

  function register(token) {
    if (typeof token === "string" && token.length >= 4) secrets.add(token);
  }

  function scrub(text) {
    return redact(text, [...secrets]);
  }

  async function send(method, path, { token, query, versioned = true, resource = "request" } = {}) {
    if (method !== "GET") {
      throw new InstagramApiError(`Method ${method} ${path} is not allowed: this client is read-only`);
    }
    if (!path.startsWith("/") || hasDotSegment(path)) {
      throw new InstagramApiError(`Path ${path} is not allowed`);
    }
    register(token);
    const url = new URL(`${baseUrl}${versioned ? `/${version}` : ""}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    url.searchParams.set("access_token", token);
    const init = {
      method,
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    };
    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      throw new InstagramApiError("network error");
    }
    let payload = null;
    try {
      const text = await response.text();
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      if (error instanceof SyntaxError) {
        payload = null;
      } else {
        throw new InstagramApiError("network error", { status: response.status });
      }
    }
    if (!response.ok) {
      const code = Number.isSafeInteger(payload?.error?.code) ? payload.error.code : null;
      const expired = code === EXPIRED_TOKEN_CODE || response.status === 401;
      throw new InstagramApiError(errorClass(response.status, code, resource, expired), {
        status: response.status,
        code,
        expiredToken: expired,
        retryable: response.status === 429 || response.status >= 500 || RATE_LIMIT_CODES.has(code),
        retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after")),
      });
    }
    if (payload === null) {
      throw new InstagramApiError(`unexpected response (${resource})`, { status: response.status });
    }
    return payload;
  }

  function get(path, options = {}) {
    return withRetry(() => send("GET", path, options), { sleep, retries: options.retries ?? 2 });
  }

  return { get, request: send, register, scrub };
}
