import { defaultSleep, messageOf, parseRetryAfter, redact, withRetry } from "./util.js";

export const BASE_URL = "https://api.stripe.com";

export class StripeApiError extends Error {
  constructor(message, { status = null, code = null, type = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = "StripeApiError";
    this.status = status;
    this.code = code;
    this.type = type;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isAuthError(error) {
  return error?.status === 401;
}

export function isPermissionError(error) {
  return error?.status === 403;
}

export function isExpiredCredential(error) {
  return error?.code === "api_key_expired" || (isAuthError(error) && /expired/i.test(error.message));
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
    } catch (error) {
      throw new StripeApiError(`request failed: ${messageOf(error, secrets)}`);
    }
    let payload = null;
    try {
      const text = await response.text();
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      if (error instanceof SyntaxError) {
        payload = null;
      } else {
        throw new StripeApiError(`failed to read response: ${messageOf(error, secrets)}`, { status: response.status });
      }
    }
    if (!response.ok) {
      const detail = payload?.error?.message ?? (response.statusText || "request failed");
      throw new StripeApiError(`HTTP ${response.status}: ${redact(detail, secrets)}`, {
        status: response.status,
        code: payload?.error?.code ?? null,
        type: payload?.error?.type ?? null,
        retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after")),
      });
    }
    if (payload === null) {
      throw new StripeApiError("response was not valid JSON", { status: response.status });
    }
    return payload;
  }

  function get(path, query) {
    return withRetry(() => send("GET", path, query), { sleep });
  }

  return { get, request: send, secrets };
}
