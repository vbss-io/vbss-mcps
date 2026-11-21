import { MAX_RETRY_DELAY_MS, defaultSleep, messageOf, nextLink, parseRetryAfter, withRetry } from "./util.js";

export const BASE_URL = "https://api.github.com";
export const API_VERSION = "2022-11-28";
const RATE_LIMIT_MESSAGE = /rate limit|abuse/i;
const DEFAULT_RATE_LIMIT_WAIT_MS = 60000;

export class GithubApiError extends Error {
  constructor(message, { status = null, rateLimited = false, retryAfterMs = null, kind = null } = {}) {
    super(message);
    this.name = "GithubApiError";
    this.status = status;
    this.rateLimited = rateLimited;
    this.retryAfterMs = retryAfterMs;
    this.kind = kind;
  }
}

export function isAuthError(error) {
  return error?.status === 401;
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

function parseExpiration(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const date = new Date(value.trim().replace(" UTC", "Z").replace(" ", "T"));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function numberHeader(headers, name) {
  const raw = headers?.get?.(name);
  if (raw === null || raw === undefined || raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function createClient({
  token,
  fetchImpl = globalThis.fetch,
  baseUrl = BASE_URL,
  sleep = defaultSleep,
  now = () => Date.now(),
  timeoutMs = 30000,
}) {
  const secrets = [token];
  const origin = new URL(baseUrl).origin;
  const state = { blockedUntilMs: 0, rateLimit: null, tokenExpiresAt: null };

  function rateLimitDelay(response) {
    const headers = response.headers;
    const retryAfter = parseRetryAfter(headers?.get?.("retry-after"), now());
    if (retryAfter !== null) return retryAfter;
    const reset = numberHeader(headers, "x-ratelimit-reset");
    if (headers?.get?.("x-ratelimit-remaining") === "0" && reset !== null) {
      return Math.max(0, reset * 1000 - now()) + 1000;
    }
    return DEFAULT_RATE_LIMIT_WAIT_MS;
  }

  function isRateLimited(response, payload) {
    if (response.status === 429) return true;
    if (response.status !== 403) return false;
    if (response.headers?.get?.("retry-after")) return true;
    if (response.headers?.get?.("x-ratelimit-remaining") === "0") return true;
    return RATE_LIMIT_MESSAGE.test(String(payload?.message ?? ""));
  }

  function resolveTarget(pathOrUrl, query) {
    let path = pathOrUrl;
    const params = new URLSearchParams();
    if (/^https?:\/\//i.test(pathOrUrl)) {
      const parsed = new URL(pathOrUrl);
      if (parsed.origin !== origin) {
        throw new GithubApiError("Pagination target is outside the GitHub API host");
      }
      path = parsed.pathname;
      for (const [key, value] of parsed.searchParams) params.set(key, value);
    }
    if (hasDotSegment(path)) {
      throw new GithubApiError(`Path ${path} is not allowed: relative segments are refused`);
    }
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    const url = new URL(`${origin}${path}`);
    url.search = params.toString();
    return url;
  }

  async function waitIfBlocked() {
    if (state.blockedUntilMs <= now()) return;
    const wait = state.blockedUntilMs - now();
    if (wait > MAX_RETRY_DELAY_MS) {
      throw new GithubApiError("rate limit exhausted", { status: 429, rateLimited: true, retryAfterMs: wait });
    }
    state.blockedUntilMs = 0;
    await sleep(wait);
  }

  async function send(method, pathOrUrl, { query } = {}) {
    if (method !== "GET") {
      throw new GithubApiError(`Method ${method} ${pathOrUrl} is not allowed: this client is read-only`);
    }
    const url = resolveTarget(pathOrUrl, query);
    await waitIfBlocked();
    const init = {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "vbss-mcp-github-readonly",
      },
      signal: AbortSignal.timeout(timeoutMs),
    };
    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      throw new GithubApiError(`request failed: ${messageOf(error, secrets)}`);
    }
    const remaining = numberHeader(response.headers, "x-ratelimit-remaining");
    const reset = numberHeader(response.headers, "x-ratelimit-reset");
    if (remaining !== null) {
      state.rateLimit = { remaining, limit: numberHeader(response.headers, "x-ratelimit-limit"), reset };
    }
    const expiresAt = parseExpiration(response.headers?.get?.("github-authentication-token-expiration"));
    if (expiresAt !== null) state.tokenExpiresAt = expiresAt;
    let payload = null;
    let unreadable = false;
    try {
      const text = await response.text();
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw new GithubApiError(`failed to read response: ${messageOf(error, secrets)}`, { status: response.status });
      }
      unreadable = true;
    }
    if (!response.ok) {
      const rateLimited = isRateLimited(response, payload);
      throw new GithubApiError(`HTTP ${response.status}`, {
        status: response.status,
        rateLimited,
        retryAfterMs: rateLimited ? rateLimitDelay(response) : null,
      });
    }
    if (remaining === 0 && reset !== null) state.blockedUntilMs = reset * 1000 + 1000;
    if (unreadable || payload === null) {
      throw new GithubApiError("response was not valid JSON", { status: response.status, kind: "shape" });
    }
    return { data: payload, next: nextLink(response.headers?.get?.("link")) };
  }

  function get(pathOrUrl, query) {
    return withRetry(() => send("GET", pathOrUrl, { query }), { sleep });
  }

  return {
    get,
    request: send,
    secrets,
    rateLimit: () => state.rateLimit,
    tokenExpiresAt: () => state.tokenExpiresAt,
  };
}
