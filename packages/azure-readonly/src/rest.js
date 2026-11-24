import { combineSignals, scopedCall } from "./deadline.js";
import { AzureRestError, classifyStatus } from "./errors.js";

export const MANAGEMENT_AUDIENCE = "https://management.azure.com/.default";
export const VAULT_AUDIENCE = "https://vault.azure.net/.default";

const VAULT_HOST = /^[a-z0-9-]{3,24}\.vault\.azure\.net$/;
const POST_ALLOWED = [/\/providers\/microsoft\.costmanagement\/(query|forecast)$/i];
const RETRYABLE = new Set([429, 502, 503, 504, 529]);
const MAX_RETRY_AFTER_SECONDS = 60;
const TOKEN_SKEW_MS = 60000;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function audienceFor(url) {
  if (url.protocol !== "https:") return null;
  if (url.hostname === "management.azure.com") return MANAGEMENT_AUDIENCE;
  if (VAULT_HOST.test(url.hostname)) return VAULT_AUDIENCE;
  return null;
}

function headerRetryAfterMs(headers) {
  const raw = headers?.get?.("retry-after");
  const seconds = Number(raw);
  if (raw !== null && raw !== undefined && raw !== "" && Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  return undefined;
}

function retryDelayMs(headers, attempt) {
  return headerRetryAfterMs(headers) ?? Math.min(2 ** attempt * 1000, 30000);
}

async function parseBody(response) {
  if (response.status === 204) return null;
  try {
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function sameCollection(link, first) {
  if (typeof link !== "string") return false;
  try {
    const url = new URL(link);
    return url.origin === first.origin && url.pathname.toLowerCase() === first.pathname.toLowerCase();
  } catch {
    return false;
  }
}

function scopedFetch(fetchImpl) {
  return (url, init) =>
    scopedCall((signal) => fetchImpl(url, signal ? { ...init, signal: combineSignals(init?.signal, signal) } : init));
}

export function createRestClient({
  credential,
  fetchImpl: rawFetch = globalThis.fetch,
  sleep = defaultSleep,
  maxRetries = 3,
  now = () => Date.now(),
}) {
  const tokens = new Map();
  const fetchImpl = scopedFetch(rawFetch);

  async function tokenFor(audience) {
    const cached = tokens.get(audience);
    if (cached && cached.expiresOn - TOKEN_SKEW_MS > now()) return cached.token;
    const result = await credential.getToken(audience);
    tokens.set(audience, { token: result.token, expiresOn: result.expiresOnTimestamp ?? now() + 300000 });
    return result.token;
  }

  async function request(method, rawUrl, { body, resource = "resource", maxRetries: retries = maxRetries, sleep: pause = sleep } = {}) {
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new AzureRestError("invalid url");
    }
    const audience = audienceFor(url);
    if (audience === null) throw new AzureRestError("host not allowed");
    if (method === "POST" && !POST_ALLOWED.some((pattern) => pattern.test(url.pathname))) {
      throw new AzureRestError("method not allowed");
    }
    if (method !== "GET" && method !== "POST") throw new AzureRestError("method not allowed");
    let token;
    try {
      token = await tokenFor(audience);
    } catch {
      throw new AzureRestError("cli auth failed");
    }
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await fetchImpl(url.toString(), {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        throw new AzureRestError("network error");
      }
      if (response.status >= 200 && response.status < 300) {
        return { status: response.status, body: await parseBody(response) };
      }
      const hinted = headerRetryAfterMs(response.headers);
      if (RETRYABLE.has(response.status) && attempt < retries) {
        if (hinted !== undefined && hinted > MAX_RETRY_AFTER_SECONDS * 1000) {
          throw new AzureRestError("throttled", response.status, hinted);
        }
        await pause(retryDelayMs(response.headers, attempt));
        continue;
      }
      throw new AzureRestError(classifyStatus(response.status, resource), response.status, hinted);
    }
  }

  async function getPaged(rawUrl, options = {}) {
    const { maxPages = 20, ...requestOptions } = options;
    const first = new URL(rawUrl);
    const items = [];
    let next = rawUrl;
    let pages = 0;
    while (next && pages < maxPages) {
      const { body } = await request("GET", next, requestOptions);
      items.push(...(body?.value ?? []));
      next = sameCollection(body?.nextLink, first) ? body.nextLink : null;
      pages += 1;
    }
    return { items, truncated: Boolean(next) };
  }

  return {
    get: (url, options) => request("GET", url, options),
    post: (url, body, options) => request("POST", url, { ...options, body }),
    getPaged,
  };
}
