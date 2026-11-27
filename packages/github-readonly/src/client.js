import { combineSignals, currentScope, raceAbort, scopedCall, TimeBudgetError } from "./deadline.js";
import { MAX_RETRY_DELAY_MS, defaultSleep, messageOf, nextLink, parseRetryAfter } from "./util.js";

export const BASE_URL = "https://api.github.com";
export const API_VERSION = "2022-11-28";
const RATE_LIMIT_MESSAGE = /rate limit|abuse/i;
const DEFAULT_RATE_LIMIT_WAIT_MS = 60000;

export class GithubApiError extends Error {
  constructor(message, { status = null, rateLimited = false, retryAfterMs = null, kind = null, blocked = false } = {}) {
    super(message);
    this.name = "GithubApiError";
    this.status = status;
    this.rateLimited = rateLimited;
    this.retryAfterMs = retryAfterMs;
    this.kind = kind;
    this.blocked = blocked;
  }
}

function refusal(message) {
  return new GithubApiError(message, { kind: "refused" });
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

const EXPIRATION_PATTERN = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?\s*(UTC|GMT|Z|[+-]\d{2}:?\d{2})?$/i;

export function parseExpiration(value) {
  if (typeof value !== "string") return null;
  const match = EXPIRATION_PATTERN.exec(value.trim());
  if (!match) return null;
  const zone = match[3] ?? "Z";
  const offset = /^[+-]/.test(zone) ? `${zone.slice(0, 3)}:${zone.slice(-2)}` : "Z";
  const date = new Date(`${match[1]}T${match[2]}${offset}`);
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
  const state = { blockedUntilMs: 0, waitUsed: false, waiting: null, hitLimit: false, rateLimit: null, tokenExpiresAt: null };

  function fitsBudget(ms) {
    const scope = currentScope();
    return scope === null || ms < scope.remainingMs();
  }

  function pause(ms) {
    const scope = currentScope();
    if (scope === null) return sleep(ms);
    return raceAbort(sleep(ms, scope.signal), scope.signal);
  }

  function sharedWait(ms) {
    state.waitUsed = true;
    const wait = pause(ms).finally(() => {
      if (state.waiting === wait) state.waiting = null;
    });
    state.waiting = wait;
    return wait;
  }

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
        throw refusal("Pagination target is outside the GitHub API host");
      }
      path = parsed.pathname;
      for (const [key, value] of parsed.searchParams) params.set(key, value);
    }
    if (hasDotSegment(path)) {
      throw refusal(`Path ${path} is not allowed: relative segments are refused`);
    }
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    const url = new URL(`${origin}${path}`);
    url.search = params.toString();
    return url;
  }

  function block(delayMs) {
    state.hitLimit = true;
    state.blockedUntilMs = Math.max(state.blockedUntilMs, now() + delayMs);
  }

  async function waitIfBlocked() {
    if (state.waiting !== null) await state.waiting;
    const wait = state.blockedUntilMs - now();
    if (wait <= 0) return;
    if (wait > MAX_RETRY_DELAY_MS || state.waitUsed || !fitsBudget(wait)) {
      state.hitLimit = true;
      throw new GithubApiError("rate limit active", { status: 429, rateLimited: true, retryAfterMs: wait, blocked: true });
    }
    state.blockedUntilMs = 0;
    await sharedWait(wait);
  }

  async function send(method, pathOrUrl, { query } = {}) {
    if (method !== "GET") {
      throw refusal(`Method ${method} ${pathOrUrl} is not allowed: this client is read-only`);
    }
    const url = resolveTarget(pathOrUrl, query);
    return scopedCall(async (scopeSignal) => {
      await waitIfBlocked();
      return exchange(url, scopeSignal);
    });
  }

  async function exchange(url, scopeSignal) {
    const init = {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "vbss-mcp-github-readonly",
      },
      signal: combineSignals(AbortSignal.timeout(timeoutMs), scopeSignal ?? undefined),
    };
    let response;
    try {
      response = await raceAbort(fetchImpl(url.toString(), init), scopeSignal ?? undefined);
    } catch (error) {
      if (scopeSignal?.aborted) throw new TimeBudgetError();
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
      const text = await raceAbort(response.text(), scopeSignal ?? undefined);
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      if (scopeSignal?.aborted) throw new TimeBudgetError();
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

  async function get(pathOrUrl, query) {
    let serverFailures = 0;
    for (;;) {
      try {
        return await send("GET", pathOrUrl, { query });
      } catch (error) {
        if (error.rateLimited && !error.blocked) {
          const delay = error.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS;
          if (state.waiting !== null) {
            state.hitLimit = true;
            await state.waiting;
            continue;
          }
          if (state.waitUsed || delay > MAX_RETRY_DELAY_MS || !fitsBudget(delay)) {
            block(delay);
            throw error;
          }
          state.hitLimit = true;
          await sharedWait(delay);
          continue;
        }
        if (error.status >= 500 && error.status <= 599 && serverFailures < 2) {
          const delay = 1000 * 2 ** serverFailures;
          if (!fitsBudget(delay)) throw error;
          await pause(delay);
          serverFailures += 1;
          continue;
        }
        throw error;
      }
    }
  }

  function startRun() {
    state.waitUsed = false;
    state.hitLimit = false;
  }

  return {
    get,
    request: send,
    secrets,
    startRun,
    wasRateLimited: () => state.hitLimit,
    rateLimit: () => state.rateLimit,
    tokenExpiresAt: () => state.tokenExpiresAt,
  };
}
