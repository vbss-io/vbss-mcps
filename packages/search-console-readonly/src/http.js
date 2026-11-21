export const MAX_RETRIES = 3;
export const BASE_DELAY_MS = 1000;
export const MAX_DELAY_MS = 60000;

export class GoogleApiError extends Error {
  constructor(message, { status = null, code = null } = {}) {
    super(message);
    this.name = "GoogleApiError";
    this.status = status;
    this.code = code;
  }
}

export function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseRetryAfter(value, nowMs) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - nowMs);
}

const ALLOWED_GET = /^https:\/\/www\.googleapis\.com\/webmasters\/v3\/sites(?:\/[^/?#]+(?:\/sitemaps(?:\/[^/?#]+)?)?)?(?:\?[^#]*)?$/;
const ALLOWED_POST = [
  /^https:\/\/www\.googleapis\.com\/webmasters\/v3\/sites\/[^/?#]+\/searchAnalytics\/query$/,
  /^https:\/\/searchconsole\.googleapis\.com\/v1\/urlInspection\/index:inspect$/,
];

export function assertAllowedRequest(method, url) {
  const text = String(url);
  const allowed = method === "GET" ? ALLOWED_GET.test(text) : method === "POST" && ALLOWED_POST.some((pattern) => pattern.test(text));
  if (!allowed) {
    throw new GoogleApiError(`Request blocked: ${method} to this endpoint is not on the read-only allowlist`);
  }
}

function isRetryable(status) {
  return status === 429 || status >= 500;
}

export async function fetchWithRetry(
  fetchImpl,
  url,
  init,
  { sleep = defaultSleep, now = () => Date.now(), retries = MAX_RETRIES } = {}
) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(url, init);
    if (!isRetryable(response.status) || attempt >= retries) return response;
    const retryAfter = parseRetryAfter(response.headers?.get?.("retry-after"), now());
    const delay = Math.min(retryAfter ?? BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
    await Promise.resolve(response.body?.cancel?.()).catch(() => {});
    await sleep(delay);
  }
}

export function parseJsonSafe(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const RPC_CODES = new Set([
  "OK",
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
]);

function rpcCode(value) {
  if (typeof value !== "string") return null;
  return RPC_CODES.has(value) ? value : "other";
}

export function createGoogleClient({ auth, fetchImpl, sleep = defaultSleep, now = () => Date.now() }) {
  async function request(method, url, body, { retries = MAX_RETRIES, onAttempt = null } = {}) {
    assertAllowedRequest(method, url);
    let refreshed = false;
    for (;;) {
      const token = await auth.getToken();
      let response;
      const attempt = onAttempt
        ? async (target, init) => {
            onAttempt();
            return fetchImpl(target, init);
          }
        : fetchImpl;
      try {
        response = await fetchWithRetry(
          attempt,
          url,
          {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              accept: "application/json",
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          },
          { sleep, now, retries }
        );
      } catch (error) {
        if (error?.budgetExhausted === true || error?.stateUnavailable === true) throw error;
        throw new GoogleApiError("Google API network error");
      }
      const text = await response.text();
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        auth.invalidate();
        continue;
      }
      const data = parseJsonSafe(text);
      if (!response.ok) {
        const code = rpcCode(data?.error?.status);
        throw new GoogleApiError(`Google API HTTP ${response.status}${code ? ` ${code}` : ""}`, { status: response.status, code });
      }
      return data ?? {};
    }
  }
  return { request };
}
