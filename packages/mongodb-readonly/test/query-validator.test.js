import test from "node:test";
import assert from "node:assert/strict";
import { validateAggregationPipeline, parseJsonSafe } from "../src/query-validator.js";

test("accepts a plain pipeline", () => {
  assert.deepEqual(validateAggregationPipeline([{ $match: {} }]), { valid: true });
});

test("rejects non-arrays, empty pipelines and malformed stages", () => {
  assert.equal(validateAggregationPipeline({}).valid, false);
  assert.equal(validateAggregationPipeline([]).valid, false);
  assert.equal(validateAggregationPipeline([null]).valid, false);
  assert.equal(validateAggregationPipeline([[]]).valid, false);
  assert.equal(validateAggregationPipeline(["x"]).valid, false);
});

test("blocks $out and $merge", () => {
  assert.match(validateAggregationPipeline([{ $out: "x" }]).reason, /\$out/);
  assert.match(validateAggregationPipeline([{ $merge: { into: "x" } }]).reason, /\$merge/);
});

test("parseJsonSafe parses or reports the label", () => {
  assert.deepEqual(parseJsonSafe("[1]", "x"), { value: [1], error: null });
  assert.match(parseJsonSafe("{", "filter").error, /Invalid JSON for filter/);
});
