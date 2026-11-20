import { messageOf, redact } from "./util.js";

export const BASE_URL = "https://www.clarity.ms";
export const INSIGHTS_PATH = "/export-data/api/v1/project-live-insights";

export class ClarityApiError extends Error {
  constructor(message, { status = null, quotaExceeded = false } = {}) {
    super(message);
    this.name = "ClarityApiError";
    this.status = status;
    this.quotaExceeded = quotaExceeded;
  }
}

export function isAuthError(error) {
  return error?.status === 401 || error?.status === 403;
}

export function createClient({ token, fetchImpl = globalThis.fetch, baseUrl = BASE_URL, timeoutMs = 30000 }) {
  const secrets = [token];

  async function getInsights({ numOfDays, dimensions = [] }) {
    const url = new URL(`${baseUrl}${INSIGHTS_PATH}`);
    url.searchParams.set("numOfDays", String(numOfDays));
    dimensions.forEach((dimension, index) => url.searchParams.set(`dimension${index + 1}`, dimension));
    const init = {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    };
    let response;
    try {
      response = await fetchImpl(url.toString(), init);
    } catch (error) {
      throw new ClarityApiError(`request failed: ${messageOf(error, secrets)}`);
    }
    let text = "";
    try {
      text = await response.text();
    } catch (error) {
      throw new ClarityApiError(`failed to read response: ${messageOf(error, secrets)}`, { status: response.status });
    }
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const detail = typeof payload?.message === "string" ? payload.message : text.slice(0, 200) || response.statusText || "request failed";
      throw new ClarityApiError(`HTTP ${response.status}: ${redact(detail, secrets)}`, {
        status: response.status,
        quotaExceeded: response.status === 429,
      });
    }
    if (payload === null) {
      throw new ClarityApiError("response was not valid JSON", { status: response.status });
    }
    return payload;
  }

  return { getInsights, secrets };
}
