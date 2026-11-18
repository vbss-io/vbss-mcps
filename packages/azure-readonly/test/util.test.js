import { test } from "node:test";
import assert from "node:assert/strict";
import { errorResult, parseCostResult, textResult, truncatedResult, withRetry } from "../src/util.js";

test("textResult and errorResult shape the MCP content", () => {
  assert.deepEqual(textResult({ a: 1 }), { content: [{ type: "text", text: '{\n  "a": 1\n}' }] });
  assert.deepEqual(errorResult("bad"), { content: [{ type: "text", text: "Error: bad" }], isError: true });
});

test("truncatedResult cuts output above the limit", () => {
  assert.equal(truncatedResult({ a: 1 }).content[0].text, '{\n  "a": 1\n}');
  assert.match(truncatedResult({ a: "x".repeat(100) }, 20).content[0].text, /TRUNCATED/);
});

test("parseCostResult maps rows to column names and tolerates empty results", () => {
  assert.deepEqual(parseCostResult({ columns: [{ name: "A" }, { name: "B" }], rows: [[1, 2]] }), {
    columns: ["A", "B"],
    rows: [{ A: 1, B: 2 }],
  });
  assert.deepEqual(parseCostResult(), { columns: [], rows: [] });
});

test("withRetry retries throttled calls and rethrows other errors", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const pending = withRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw Object.assign(new Error("Too many requests"), { statusCode: 429 });
    return "ok";
  });
  for (let i = 0; i < 2; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(10000);
  }
  assert.equal(await pending, "ok");
  assert.equal(attempts, 3);
  await assert.rejects(() => withRetry(async () => {
    throw new Error("nope");
  }), /nope/);
});

test("withRetry gives up after the retry budget", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = withRetry(async () => {
    throw Object.assign(new Error("slow down"), { statusCode: 429 });
  }, 1);
  const settled = assert.rejects(() => pending, /slow down/);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(10000);
  await settled;
});
