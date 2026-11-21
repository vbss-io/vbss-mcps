import { defaultSleep, messageOf, parseRetryAfter, redact, withRetry } from "./util.js";

export const BASE_URL = "https://api.vercel.com";
export const POST_ALLOWLIST = new Set(["/v2/observability/query"]);
export const MAX_JSONL_ROWS = 200000;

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

function parseJsonl(text) {
  const rows = [];
  let invalid = 0;
  let truncated = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (rows.length >= MAX_JSONL_ROWS) {
      truncated = true;
      break;
    }
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      invalid += 1;
    }
  }
  return { rows, invalid, truncated };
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

export function createClient({ token, teamId = null, fetchImpl = globalThis.fetch, baseUrl = BASE_URL, sleep = defaultSleep, timeoutMs = 30000 }) {
  const secrets = [token];

  async function send(method, path, { query, team = true, body, format = "json" } = {}) {
    const allowedPost = method === "POST" && POST_ALLOWLIST.has(path);
    if (method !== "GET" && !allowedPost) {
      throw new VercelApiError(`Method ${method} ${path} is not allowed: this client is read-only`);
    }
    if (hasDotSegment(path)) {
      throw new VercelApiError(`Path ${path} is not allowed: relative segments are refused`);
    }
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    if (teamId !== null && team) url.searchParams.set("teamId", teamId);
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
    if (allowedPost) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body ?? {});
    }
    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      throw new VercelApiError(`request failed: ${messageOf(error, secrets)}`);
    }
    let payload = null;
    let text = "";
    try {
      text = await response.text();
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      if (error instanceof SyntaxError) {
        payload = null;
      } else {
        throw new VercelApiError(`failed to read response: ${messageOf(error, secrets)}`, { status: response.status });
      }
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
    if (format === "jsonl") return parseJsonl(text);
    if (payload === null) {
      throw new VercelApiError("response was not valid JSON", { status: response.status });
    }
    return payload;
  }

  function get(path, query, options = {}) {
    return withRetry(() => send("GET", path, { query, ...options }), { sleep });
  }

  function post(path, body, query, options = {}) {
    return withRetry(() => send("POST", path, { query, body, ...options }), { sleep });
  }

  return { get, post, request: send, secrets };
}
