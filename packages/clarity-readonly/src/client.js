import { SafeError } from "./util.js";

export const BASE_URL = "https://www.clarity.ms";
export const INSIGHTS_PATH = "/export-data/api/v1/project-live-insights";
export const RESOURCE = "live insights";

export class ClarityApiError extends SafeError {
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

export function shapeError() {
  return new ClarityApiError(`unrecognized response shape (${RESOURCE})`, { status: 200 });
}

function classOf(status) {
  if (status === 400) return "bad request";
  if (status === 401) return "unauthorized";
  if (status === 403) return "permission denied (project insights)";
  if (status === 404) return "not found";
  if (status === 429) return "rate limited";
  return `clarity error ${Number.isInteger(status) && status >= 100 && status <= 599 ? status : 500}`;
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
    } catch {
      throw new ClarityApiError("network error");
    }
    if (!response.ok) {
      throw new ClarityApiError(classOf(response.status), { status: response.status, quotaExceeded: response.status === 429 });
    }
    let text;
    try {
      text = await response.text();
    } catch {
      throw new ClarityApiError("network error", { status: response.status });
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new ClarityApiError(`unexpected response (${RESOURCE})`, { status: response.status });
    }
    if (payload === null) throw new ClarityApiError(`unexpected response (${RESOURCE})`, { status: response.status });
    return payload;
  }

  return { getInsights, secrets };
}
