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

function retryDelayMs(headers, attempt) {
  const raw = headers?.get?.("retry-after");
  const seconds = Number(raw);
  if (raw !== null && raw !== undefined && raw !== "" && Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds, MAX_RETRY_AFTER_SECONDS) * 1000;
  }
  return Math.min(2 ** attempt * 1000, 30000);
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

function sameOrigin(link, origin) {
  if (typeof link !== "string") return false;
  try {
    return new URL(link).origin === origin;
  } catch {
    return false;
  }
}

export function createRestClient({
  credential,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  maxRetries = 3,
  now = () => Date.now(),
}) {
  const tokens = new Map();

  async function tokenFor(audience) {
    const cached = tokens.get(audience);
    if (cached && cached.expiresOn - TOKEN_SKEW_MS > now()) return cached.token;
    const result = await credential.getToken(audience);
    tokens.set(audience, { token: result.token, expiresOn: result.expiresOnTimestamp ?? now() + 300000 });
    return result.token;
  }

  async function request(method, rawUrl, { body, resource = "resource", service = "azure" } = {}) {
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
      throw new AzureRestError("authentication error");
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
      if (RETRYABLE.has(response.status) && attempt < maxRetries) {
        await sleep(retryDelayMs(response.headers, attempt));
        continue;
      }
      throw new AzureRestError(classifyStatus(response.status, resource, service), response.status);
    }
  }

  async function getPaged(rawUrl, { resource, service, maxPages = 20 } = {}) {
    const origin = new URL(rawUrl).origin;
    const items = [];
    let next = rawUrl;
    let pages = 0;
    while (next && pages < maxPages) {
      const { body } = await request("GET", next, { resource, service });
      items.push(...(body?.value ?? []));
      next = sameOrigin(body?.nextLink, origin) ? body.nextLink : null;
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
