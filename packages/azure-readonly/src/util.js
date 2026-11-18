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
    content: [{
      type: "text",
      text: output.slice(0, maxChars) + `\n\n... TRUNCATED (${output.length} chars). Narrow your query.`,
    }],
  };
}

export async function withRetry(fn, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const isTooMany = error.statusCode === 429 || (error.message && error.message.includes("Too many requests"));
      if (!isTooMany || attempt === retries) throw error;
      const delay = error.retryAfterMs ?? (attempt + 1) * 5000;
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
