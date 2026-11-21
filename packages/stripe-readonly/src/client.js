import { defaultSleep, parseRetryAfter, withRetry } from "./util.js";

export const BASE_URL = "https://api.stripe.com";

export class StripeApiError extends Error {
  constructor(message, { status = null, retryAfterMs = null, className = null, expired = false } = {}) {
    super(message);
    this.name = "StripeApiError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.className = className;
    this.expired = expired;
  }
}

export function resourceOf(path) {
  const segment = String(path).split("/")[2] ?? "";
  return /^[a-z_]+$/.test(segment) ? segment : "unknown";
}

export function shapeError(resource) {
  const className = `unrecognized response shape (${resource})`;
  return new StripeApiError(className, { status: 200, className });
}

export function unexpectedResponse(resource) {
  const className = `unexpected response (${resource})`;
  return new StripeApiError(className, { status: 200, className });
}

export function isAuthError(error) {
  return error?.status === 401;
}

export function isPermissionError(error) {
  return error?.status === 403;
}

export function isExpiredCredential(error) {
  return error?.expired === true;
}

export function buildQuery(params, searchParams = new URLSearchParams()) {
  const append = (name, value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      for (const item of value) append(`${name}[]`, item);
    } else if (typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) append(`${name}[${key}]`, inner);
    } else {
      searchParams.append(name, String(value));
    }
  };
  for (const [name, value] of Object.entries(params ?? {})) append(name, value);
  return searchParams;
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

function expiredBy(status, payload) {
  const error = payload !== null && typeof payload === "object" ? payload.error : null;
  if (error === null || typeof error !== "object") return false;
  if (error.code === "api_key_expired") return true;
  return status === 401 && typeof error.message === "string" && /expired/i.test(error.message);
}

export function createClient({ apiKey, apiVersion, fetchImpl = globalThis.fetch, baseUrl = BASE_URL, sleep = defaultSleep, timeoutMs = 30000 }) {
  const secrets = [apiKey];

  async function send(method, path, query) {
    if (method !== "GET") {
      throw new StripeApiError(`Method ${method} ${path} is not allowed: this client is read-only`);
    }
    if (!path.startsWith("/v1/") || hasDotSegment(path)) {
      throw new StripeApiError(`Path ${path} is not allowed`);
    }
    const url = new URL(`${baseUrl}${path}`);
    buildQuery(query, url.searchParams);
    const init = {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, "Stripe-Version": apiVersion, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    };
    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch {
      throw new StripeApiError("network error", { className: "network error" });
    }
    let payload = null;
    try {
      const text = await response.text();
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      if (error instanceof SyntaxError) {
        payload = null;
      } else {
        throw new StripeApiError("network error", { status: null, className: "network error" });
      }
    }
    const status = Number.isInteger(response.status) ? response.status : null;
    if (!response.ok) {
      throw new StripeApiError(`HTTP ${status}`, {
        status,
        expired: expiredBy(status, payload),
        retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after")),
      });
    }
    if (payload === null) throw unexpectedResponse(resourceOf(path));
    return payload;
  }

  function get(path, query) {
    return withRetry(() => send("GET", path, query), { sleep });
  }

  return { get, request: send, secrets };
}
