import { messageOf } from "./util.js";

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

const DATA_HOST = "analyticsdata.googleapis.com";
const ALLOWED_HOSTS = [DATA_HOST, "analyticsadmin.googleapis.com"];
const READ_ONLY_POST_PATHS = [/^\/v1beta\/properties\/\d+:runReport$/, /^\/v1beta\/properties\/\d+:runRealtimeReport$/];

export function assertReadOnlyRequest(method, url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new GoogleApiError("Blocked request: invalid URL");
  }
  if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.includes(parsed.hostname)) {
    throw new GoogleApiError(`Blocked request: host ${parsed.hostname} is not a Google Analytics API`);
  }
  if (method === "GET") return;
  if (method === "POST" && parsed.hostname === DATA_HOST && READ_ONLY_POST_PATHS.some((pattern) => pattern.test(parsed.pathname))) return;
  throw new GoogleApiError(`Blocked request: ${method} ${parsed.pathname} is not a read-only endpoint`);
}

export function createGoogleClient({ auth, fetchImpl, sleep = defaultSleep, now = () => Date.now() }) {
  async function request(method, url, body) {
    assertReadOnlyRequest(method, url);
    let refreshed = false;
    for (;;) {
      const token = await auth.getToken();
      let response;
      try {
        response = await fetchWithRetry(
          fetchImpl,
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
          { sleep, now }
        );
      } catch (error) {
        throw new GoogleApiError(`Google API request failed: ${auth.redact(messageOf(error))}`);
      }
      const text = await response.text();
      if (response.status === 401 && !refreshed) {
        refreshed = true;
        auth.invalidate();
        continue;
      }
      const data = parseJsonSafe(text);
      if (!response.ok) {
        const code = typeof data?.error?.status === "string" ? data.error.status : null;
        const detail = data?.error?.message ?? (text ? text.slice(0, 300) : "no response body");
        throw new GoogleApiError(
          auth.redact(`Google API HTTP ${response.status}${code ? ` ${code}` : ""}: ${detail}`).slice(0, 600),
          { status: response.status, code }
        );
      }
      return data ?? {};
    }
  }
  return { request };
}
