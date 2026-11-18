import test from "node:test";
import assert from "node:assert/strict";
import { parseAllowlist, Allowlist } from "../src/allowlist.js";

const ENV = "MONGO_ACME_ALLOW";

test("absent env returns null", () => {
  assert.equal(parseAllowlist(undefined, ENV), null);
});

test("parses db, db.* and db.collection entries with trimming and empty entries", () => {
  const list = parseAllowlist(" sales , ,hr.*, ops.jobs ,ops.a.b,", ENV);
  assert.ok(list instanceof Allowlist);
  assert.deepEqual([...list.databases].sort(), ["hr", "sales"]);
  assert.deepEqual([...list.collections.get("ops")].sort(), ["a.b", "jobs"]);
  assert.equal(list.isCollectionAllowed("sales", "anything"), true);
  assert.equal(list.isCollectionAllowed("hr", "x"), true);
  assert.equal(list.isCollectionAllowed("ops", "jobs"), true);
  assert.equal(list.isCollectionAllowed("ops", "a.b"), true);
  assert.equal(list.isCollectionAllowed("ops", "a"), false);
  assert.equal(list.isCollectionAllowed("ops", "other"), false);
  assert.equal(list.isCollectionAllowed("none", "jobs"), false);
});

test("database visibility covers whole databases and databases with allowed collections", () => {
  const list = parseAllowlist("sales,ops.jobs", ENV);
  assert.equal(list.isDatabaseVisible("sales"), true);
  assert.equal(list.isDatabaseVisible("ops"), true);
  assert.equal(list.isDatabaseVisible("hr"), false);
});

for (const raw of ["", " , ", ".coll", "*", "*.coll", "db.co*ll", "db.", "d*b.coll", "d*b", "db.*.x", "db.a*"]) {
  test(`rejects invalid allowlist ${JSON.stringify(raw)}`, () => {
    assert.throws(() => parseAllowlist(raw, ENV), (error) => error.message.includes(ENV));
  });
}

test("assertDatabase and assertCollection throw messages naming the env var", () => {
  const list = parseAllowlist("demo.items", ENV);
  assert.doesNotThrow(() => list.assertDatabase("demo"));
  assert.throws(() => list.assertDatabase("other"), /Database "other" is not allowed by MONGO_ACME_ALLOW/);
  assert.doesNotThrow(() => list.assertCollection("demo", "items"));
  assert.throws(() => list.assertCollection("demo", "secrets"), /Collection "demo\.secrets" is not allowed by MONGO_ACME_ALLOW/);
});

const list = parseAllowlist("demo.items,demo.tags,shared", ENV);

function allowed(pipeline, database = "demo") {
  assert.doesNotThrow(() => list.assertPipeline(pipeline, database));
}

function denied(pipeline, match, database = "demo") {
  assert.throws(() => list.assertPipeline(pipeline, database), match);
}

test("pipeline without references is allowed", () => {
  allowed([{ $match: { a: 1 } }, { $group: { _id: "$a", n: { $sum: 1 } } }]);
});

test("$lookup with string from", () => {
  allowed([{ $lookup: { from: "tags", localField: "a", foreignField: "b", as: "t" } }]);
  denied([{ $lookup: { from: "secrets", localField: "a", foreignField: "b", as: "t" } }], /demo\.secrets.*MONGO_ACME_ALLOW/);
});

test("$lookup without from (documents pipeline) is allowed", () => {
  allowed([{ $lookup: { pipeline: [{ $documents: [{ a: 1 }] }], as: "t" } }]);
});

test("$lookup with object from and db", () => {
  allowed([{ $lookup: { from: { db: "shared", coll: "anything" }, localField: "a", foreignField: "b", as: "t" } }]);
  denied([{ $lookup: { from: { db: "other", coll: "logs" }, localField: "a", foreignField: "b", as: "t" } }], /other\.logs/);
  denied([{ $lookup: { from: { db: "demo", coll: "secrets" }, as: "t" } }], /demo\.secrets/);
});

test("$lookup with object from without db uses the context database", () => {
  allowed([{ $lookup: { from: { coll: "tags" }, as: "t" } }]);
  denied([{ $lookup: { from: { coll: "secrets" }, as: "t" } }], /demo\.secrets/);
});

test("$lookup with unsupported shapes is denied", () => {
  denied([{ $lookup: "tags" }], /unsupported shape/);
  denied([{ $lookup: ["tags"] }], /unsupported shape/);
  denied([{ $lookup: null }], /unsupported shape/);
  denied([{ $lookup: { from: 5, as: "t" } }], /unsupported collection reference/);
  denied([{ $lookup: { from: { db: "demo" }, as: "t" } }], /unsupported collection reference/);
});

test("$lookup nested pipeline is inspected", () => {
  allowed([{ $lookup: { from: "tags", pipeline: [{ $lookup: { from: "items", as: "i" } }], as: "t" } }]);
  denied([{ $lookup: { from: "tags", pipeline: [{ $lookup: { from: "secrets", as: "i" } }], as: "t" } }], /demo\.secrets/);
});

const narrow = parseAllowlist("demo.items,shared.z", ENV);

test("nested pipeline of a cross-database $lookup is checked against both databases", () => {
  assert.throws(
    () =>
      narrow.assertPipeline(
        [{ $lookup: { from: { db: "shared", coll: "z" }, pipeline: [{ $lookup: { from: "items", as: "i" } }], as: "t" } }],
        "demo"
      ),
    /shared.items/
  );
  assert.doesNotThrow(() =>
    narrow.assertPipeline(
      [{ $lookup: { from: { db: "shared", coll: "z" }, pipeline: [{ $lookup: { from: { db: "shared", coll: "z" }, as: "i" } }], as: "t" } }],
      "demo"
    )
  );
});

test("$graphLookup", () => {
  allowed([{ $graphLookup: { from: "items", startWith: "$a", connectFromField: "a", connectToField: "b", as: "g" } }]);
  denied([{ $graphLookup: { from: "secrets", startWith: "$a", connectFromField: "a", connectToField: "b", as: "g" } }], /demo\.secrets/);
  denied([{ $graphLookup: { startWith: "$a", as: "g" } }], /unsupported collection reference/);
  denied([{ $graphLookup: "items" }], /unsupported shape/);
});

test("$unionWith string and object forms", () => {
  allowed([{ $unionWith: "items" }]);
  denied([{ $unionWith: "secrets" }], /demo\.secrets/);
  allowed([{ $unionWith: { coll: "tags", pipeline: [{ $match: { a: 1 } }] } }]);
  denied([{ $unionWith: { coll: "secrets", pipeline: [{ $match: { a: 1 } }] } }], /demo\.secrets/);
  allowed([{ $unionWith: { pipeline: [{ $documents: [{ a: 1 }] }] } }]);
  allowed([{ $unionWith: { db: "shared", coll: "anything" } }]);
  denied([{ $unionWith: { db: "other", coll: "logs" } }], /other\.logs/);
  denied([{ $unionWith: { coll: 7 } }], /unsupported collection reference/);
  denied([{ $unionWith: 7 }], /unsupported shape/);
});

test("$unionWith nested pipeline is inspected", () => {
  denied([{ $unionWith: { coll: "items", pipeline: [{ $lookup: { from: "secrets", as: "s" } }] } }], /demo\.secrets/);
  assert.throws(
    () => narrow.assertPipeline([{ $unionWith: { db: "shared", coll: "z", pipeline: [{ $lookup: { from: "items", as: "s" } }] } }], "demo"),
    /shared\.items/
  );
});

test("$facet sub-pipelines are inspected", () => {
  allowed([{ $facet: { a: [{ $lookup: { from: "items", as: "i" } }], b: [{ $unionWith: "tags" }] } }]);
  denied([{ $facet: { a: [{ $match: {} }], b: [{ $lookup: { from: "secrets", as: "i" } }] } }], /demo\.secrets/);
  denied([{ $facet: { a: [{ $facet: { c: [{ $unionWith: "secrets" }] } }] } }], /demo\.secrets/);
});

test("scalars and nulls inside pipelines are ignored", () => {
  allowed([{ $match: { a: null, b: 1, c: "x", d: [1, "y", null] } }]);
});
