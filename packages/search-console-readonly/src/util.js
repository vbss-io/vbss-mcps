import { createHash } from "node:crypto";

const REDACTED = "[redacted]";
const MIN_SECRET_LENGTH = 8;

export function messageOf(error) {
  return error?.message ? String(error.message) : String(error);
}

export function redactSecrets(text, known = []) {
  let output = String(text);
  for (const secret of known) {
    if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) continue;
    output = output.split(secret).join(REDACTED);
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) output = output.split(escaped).join(REDACTED);
  }
  return output
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED)
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, REDACTED)
    .replace(/ya29\.[\w.-]+/g, REDACTED)
    .replace(/Bearer\s+[\w.~+/=-]+/gi, `Bearer ${REDACTED}`);
}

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

export function truncatedResult(data, maxChars = 100000) {
  const output = JSON.stringify(data, null, 2);
  if (output.length <= maxChars) {
    return { content: [{ type: "text", text: output }] };
  }
  return {
    content: [
      {
        type: "text",
        text: output.slice(0, maxChars) + `\n\n... TRUNCATED (${output.length} chars). Narrow your query.`,
      },
    ],
  };
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function compareStrings(a, b) {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function numberOf(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function ratioOf(value) {
  const number = numberOf(value);
  return number !== null && number >= 0 && number <= 1 ? number : null;
}

export function countOf(value) {
  const number = numberOf(value);
  return number !== null && number >= 0 ? number : null;
}

export function positionOf(value) {
  const number = numberOf(value);
  return number !== null && number >= 1 ? number : null;
}

export function int64Of(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  return typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : null;
}

export const BUDGET_CLASS = "time budget exhausted";

export function errorClass(error, resource) {
  if (error?.name === "TimeBudgetError") return BUDGET_CLASS;
  const status = error?.status ?? null;
  if (status === null) return `network error (${resource})`;
  if (status === 404) return `not found (${resource})`;
  if (status === 401 || status === 403) return `permission denied (${resource})`;
  if (status === 429) return `rate limited (${resource})`;
  return `search console error ${status} (${resource})`;
}

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function sortedDimensions(dimensions) {
  return JSON.stringify(Object.fromEntries(Object.entries(dimensions).sort(([a], [b]) => compareStrings(a, b))));
}
