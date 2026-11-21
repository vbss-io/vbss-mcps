import { defaultSleep, messageOf, parseRetryAfter, redact, withRetry } from "./util.js";

export const BASE_URL = "https://api.cloudflare.com/client/v4";
const GRAPHQL_PATH = "/graphql";
const MUTATION_PATTERN = /mutation/i;
const COMMENT_PATTERN = /#[^\r\n]*/g;
const WHITESPACE_PATTERN = /\s+/g;

function containsMutation(queryText) {
  if (MUTATION_PATTERN.test(queryText)) return true;
  return MUTATION_PATTERN.test(queryText.replace(COMMENT_PATTERN, " ").replace(WHITESPACE_PATTERN, ""));
}

function assertReadOnly(method, path, body) {
  if (method === "GET") return;
  if (method !== "POST" || path !== GRAPHQL_PATH) {
    throw new CloudflareApiError(`Method ${method} ${path} is not allowed: this client is read-only`);
  }
  if (typeof body?.query !== "string" || containsMutation(body.query)) {
    throw new CloudflareApiError("GraphQL mutations are not allowed: this client is read-only");
  }
}

export class CloudflareApiError extends Error {
  constructor(message, { status = null, code = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = "CloudflareApiError";
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isAuthError(error) {
  return error?.status === 401 || error?.status === 403;
}

function describeErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  return errors.map((item) => item?.message ?? String(item)).join("; ");
}

function firstCode(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  return errors[0]?.code ?? errors[0]?.extensions?.code ?? null;
}

export function createClient({ token, restToken = token, fetchImpl = globalThis.fetch, baseUrl = BASE_URL, sleep = defaultSleep, timeoutMs = 30000 }) {
  const secrets = restToken === token ? [token] : [token, restToken];

  async function send(method, path, { query, body, primary = false } = {}) {
    assertReadOnly(method, path, body);
    const url = new URL(`${baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    const bearer = primary || method === "POST" ? token : restToken;
    const headers = { Authorization: `Bearer ${bearer}`, Accept: "application/json" };
    const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      throw new CloudflareApiError(`request failed: ${messageOf(error, secrets)}`);
    }
    let payload = null;
    try {
      const text = await response.text();
      payload = text ? JSON.parse(text) : null;
    } catch (error) {
      if (error instanceof SyntaxError) {
        payload = null;
      } else {
        throw new CloudflareApiError(`failed to read response: ${messageOf(error, secrets)}`, { status: response.status });
      }
    }
    if (!response.ok) {
      const detail = describeErrors(payload?.errors) ?? (response.statusText || "request failed");
      throw new CloudflareApiError(`HTTP ${response.status}: ${redact(detail, secrets)}`, {
        status: response.status,
        code: firstCode(payload?.errors),
        retryAfterMs: parseRetryAfter(response.headers?.get?.("retry-after")),
      });
    }
    if (payload === null) {
      throw new CloudflareApiError("response was not valid JSON", { status: response.status });
    }
    return payload;
  }

  async function get(path, query, { primary = false } = {}) {
    const payload = await withRetry(() => send("GET", path, { query, primary }), { sleep });
    if (payload.success === false) {
      throw new CloudflareApiError(redact(describeErrors(payload.errors) ?? "request was not successful", secrets), {
        status: 200,
        code: firstCode(payload.errors),
      });
    }
    return payload.result;
  }

  async function graphql(queryText, variables) {
    const payload = await withRetry(
      () => send("POST", GRAPHQL_PATH, { body: { query: queryText, variables } }),
      { sleep }
    );
    const errors = describeErrors(payload.errors);
    if (errors !== null) {
      throw new CloudflareApiError(redact(errors, secrets), { status: 200, code: firstCode(payload.errors) });
    }
    return payload.data;
  }

  return { get, graphql, request: send, secrets };
}
