import { safeFailureMessage } from "./errors.js";

export function textResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

export function errorResult(message) {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

export function failureResult(error, feature, resource = feature) {
  return errorResult(safeFailureMessage(error, feature, resource));
}

export function truncatedResult(data, maxChars = 100000) {
  const output = JSON.stringify(data, null, 2);
  if (output.length <= maxChars) {
    return { content: [{ type: "text", text: output }] };
  }
  return {
    content: [{
      type: "text",
      text: output.slice(0, maxChars) + `\n\n... TRUNCATED (${output.length} chars). Narrow your query.`,
    }],
  };
}

function retryAfterOf(error) {
  const headers = error?.response?.headers;
  const raw = typeof headers?.get === "function" ? headers.get("retry-after") : undefined;
  const seconds = Number(raw);
  if (raw === undefined || raw === null || raw === "" || !Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds, 60) * 1000;
}

export async function withRetry(fn, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const isTooMany = error.statusCode === 429 || (error.message && error.message.includes("Too many requests"));
      if (!isTooMany || attempt === retries) throw error;
      const delay = error.retryAfterMs ?? retryAfterOf(error) ?? (attempt + 1) * 5000;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

export function parseCostResult(result = {}) {
  const columns = (result.columns || []).map((c) => c.name);
  const rows = (result.rows || []).map((row) => {
    const obj = {};
    columns.forEach((col, i) => { obj[col] = row[i]; });
    return obj;
  });
  return { columns, rows };
}
