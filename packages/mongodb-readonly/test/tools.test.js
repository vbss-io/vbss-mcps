import test from "node:test";
import assert from "node:assert/strict";
import { registerTools } from "../src/tools.js";
import { makeManager, makeFakeServer, parseText, org } from "./helpers.js";

function setup(allow, options = {}, extra = {}) {
  const { manager, calls, pipelines } = makeManager([org("demo", allow, extra)], options);
  const server = makeFakeServer();
  registerTools(server, manager, 1000);
  return { server, calls, pipelines };
}

function assertDenied(result, text) {
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not allowed by MONGO_DEMO_ALLOW/);
  if (text) assert.match(result.content[0].text, text);
}

const COLLECTION_TOOLS = [
  ["describe_collection", {}, "find:"],
  ["get_indexes", {}, "indexes:"],
  ["get_sample_data", {}, "find:"],
  ["find_documents", {}, "find:"],
  ["aggregate", { pipeline: '[{"$match":{}}]' }, "aggregate:"],
  ["count_documents", {}, "count:"],
  ["distinct_values", { field: "f" }, "distinct:"],
];

for (const [tool, extra, marker] of COLLECTION_TOOLS) {
  test(`${tool} is served for an allowed collection`, async () => {
    const { server, calls } = setup("demo.items");
    const result = await server.call(tool, { org: "demo", collection: "items", filter: "{}", ...extra });
    assert.equal(result.isError, undefined);
    assert.ok(calls.includes(`${marker}demo.items`), calls.join(","));
  });

  test(`${tool} rejects a collection outside the allowlist without contacting the server`, async () => {
    const { server, calls } = setup("demo.items");
    const result = await server.call(tool, { org: "demo", collection: "secrets", filter: "{}", ...extra });
    assertDenied(result, /demo\.secrets/);
    assert.deepEqual(calls, []);
  });

  test(`${tool} rejects an explicit database outside the allowlist without contacting the server`, async () => {
    const { server, calls } = setup("demo.items");
    const result = await server.call(tool, { org: "demo", database: "other", collection: "items", filter: "{}", ...extra });
    assertDenied(result, /other\.items/);
    assert.deepEqual(calls, []);
  });

  test(`${tool} accepts an explicit database allowed as a whole`, async () => {
    const { server, calls } = setup("demo.items,other");
    const result = await server.call(tool, { org: "demo", database: "other", collection: "logs", filter: "{}", ...extra });
    assert.equal(result.isError, undefined);
    assert.ok(calls.some((entry) => entry.endsWith("other.logs")));
  });

  test(`${tool} rejects the default database when the allowlist names only another`, async () => {
    const { server, calls } = setup("other.logs");
    const result = await server.call(tool, { org: "demo", collection: "items", filter: "{}", ...extra });
    assertDenied(result, /demo\.items/);
    assert.deepEqual(calls, []);
  });
}

test("collections with dots after the first one are matched as a single collection name", async () => {
  const { server } = setup("demo.a.b");
  assert.equal((await server.call("get_indexes", { org: "demo", collection: "a.b" })).isError, undefined);
  assertDenied(await server.call("get_indexes", { org: "demo", collection: "a" }));
  assertDenied(await server.call("get_indexes", { org: "demo", collection: "b" }));
});

test("list_organizations flags an active allowlist without leaking values", async () => {
  const { manager } = makeManager([org("plain"), org("fenced", "demo.items")]);
  const server = makeFakeServer();
  registerTools(server, manager, 1000);
  const text = (await server.call("list_organizations")).content[0].text;
  const list = JSON.parse(text);
  assert.equal(list[0].allowlist_active, undefined);
  assert.equal(list[1].allowlist_active, true);
  assert.equal(text.includes("demo.items"), false);
  assert.equal(text.includes("mongodb://"), false);
});

test("list_databases returns only allowed databases", async () => {
  const { server } = setup("demo.items,other");
  const names = parseText(await server.call("list_databases", { org: "demo" })).map((db) => db.name);
  assert.deepEqual(names, ["demo", "other"]);
});

test("list_databases fallback is filtered when listDatabases is unauthorized", async () => {
  const unauthorized = Object.assign(new Error("nope"), { codeName: "Unauthorized", code: 13 });
  const allowed = setup("demo.items", { listDatabasesError: unauthorized });
  const shown = parseText(await allowed.server.call("list_databases", { org: "demo" }));
  assert.equal(shown.length, 1);
  assert.equal(shown[0].name, "demo");
  assert.match(shown[0].note, /not authorized/);
  const hidden = setup("other.logs", { listDatabasesError: unauthorized });
  assert.deepEqual(parseText(await hidden.server.call("list_databases", { org: "demo" })), []);
});

test("list_databases without allowlist keeps the unauthorized fallback and other errors", async () => {
  const unauthorized = Object.assign(new Error("nope"), { codeName: "Unauthorized", code: 13 });
  const plain = setup(undefined, { listDatabasesError: unauthorized });
  const shown = parseText(await plain.server.call("list_databases", { org: "demo" }));
  assert.equal(shown[0].name, "demo");
  const boom = setup(undefined, { listDatabasesError: new Error("boom") });
  const result = await boom.server.call("list_databases", { org: "demo" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /boom/);
});

test("list_databases reports an unknown organization from the fallback path", async () => {
  const { server } = setup(undefined);
  const result = await server.call("list_databases", { org: "zzz" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Organization "zzz" not found/);
});

test("list_collections returns only allowed collections", async () => {
  const { server } = setup("demo.items,demo.a.b");
  const names = parseText(await server.call("list_collections", { org: "demo" })).map((col) => col.name);
  assert.deepEqual(names, ["items", "a.b"]);
});

test("list_collections with a whole database allowed returns everything", async () => {
  const { server } = setup("demo.*");
  const names = parseText(await server.call("list_collections", { org: "demo" })).map((col) => col.name);
  assert.deepEqual(names, ["items", "secrets", "a.b"]);
});

test("list_collections rejects a database outside the allowlist without contacting the server", async () => {
  const { server, calls } = setup("demo.items");
  assertDenied(await server.call("list_collections", { org: "demo", database: "hidden" }), /hidden/);
  assert.deepEqual(calls, []);
});

test("get_collection_stats only inspects allowed collections", async () => {
  const { server, calls } = setup("demo.items");
  const stats = parseText(await server.call("get_collection_stats", { org: "demo" }));
  assert.deepEqual(stats.map((item) => item.collection), ["items"]);
  assert.equal(stats[0].document_count, 2);
  assert.deepEqual(calls.filter((entry) => entry.startsWith("collStats")), ["collStats:demo.items"]);
});

test("get_collection_stats rejects a database outside the allowlist without contacting the server", async () => {
  const { server, calls } = setup("demo.items");
  assertDenied(await server.call("get_collection_stats", { org: "demo", database: "other" }));
  assert.deepEqual(calls, []);
});

test("get_collection_stats reports per-collection failures", async () => {
  const { server } = setup("demo.items", { statsError: true });
  const stats = parseText(await server.call("get_collection_stats", { org: "demo" }));
  assert.deepEqual(stats, [{ collection: "items", error: "Unable to retrieve stats" }]);
});

test("describe_collection infers fields from sampled documents", async () => {
  const { server } = setup("demo.items");
  const described = parseText(await server.call("describe_collection", { org: "demo", collection: "items", sample_size: 5 }));
  const types = Object.fromEntries(described.inferred_fields.map((field) => [field.path, field.types]));
  assert.deepEqual(types.nested, ["object"]);
  assert.deepEqual(types["nested.a"], ["number"]);
  assert.deepEqual(types.when, ["date"]);
  assert.deepEqual(types.tags, ["array"]);
  assert.deepEqual(types.nothing, ["null"]);
});

test("aggregate allows nested references inside the allowlist", async () => {
  const { server, pipelines } = setup("demo.items,demo.tags,shared");
  const pipeline = [
    { $lookup: { from: "tags", localField: "a", foreignField: "b", as: "t" } },
    { $unionWith: { coll: "items", pipeline: [{ $lookup: { from: { db: "shared", coll: "z" }, as: "s" } }] } },
    { $graphLookup: { from: "items", startWith: "$a", connectFromField: "a", connectToField: "b", as: "g" } },
    { $facet: { x: [{ $lookup: { from: "tags", as: "t" } }], y: [{ $unionWith: "items" }] } },
  ];
  const result = await server.call("aggregate", { org: "demo", collection: "items", pipeline: JSON.stringify(pipeline) });
  assert.equal(result.isError, undefined);
  assert.equal(pipelines.length, 1);
  assert.deepEqual(pipelines[0].at(-1), { $limit: 1000 });
});

for (const [name, stage] of [
  ["$lookup", { $lookup: { from: "secrets", localField: "a", foreignField: "b", as: "t" } }],
  ["$lookup with db", { $lookup: { from: { db: "other", coll: "logs" }, as: "t" } }],
  ["$graphLookup", { $graphLookup: { from: "secrets", startWith: "$a", connectFromField: "a", connectToField: "b", as: "g" } }],
  ["$unionWith", { $unionWith: "secrets" }],
  ["$unionWith with db", { $unionWith: { db: "other", coll: "logs" } }],
  ["$facet", { $facet: { x: [{ $lookup: { from: "secrets", as: "t" } }] } }],
  ["$facet nested union", { $facet: { x: [{ $unionWith: { coll: "items", pipeline: [{ $lookup: { from: "secrets", as: "t" } }] } }] } }],
]) {
  test(`aggregate rejects ${name} referencing a forbidden collection without contacting the server`, async () => {
    const { server, calls, pipelines } = setup("demo.items");
    const result = await server.call("aggregate", { org: "demo", collection: "items", pipeline: JSON.stringify([stage]) });
    assertDenied(result);
    assert.deepEqual(calls, []);
    assert.deepEqual(pipelines, []);
  });
}

test("aggregate still blocks $out and $merge with an allowlist", async () => {
  const { server, calls } = setup("demo.items");
  const result = await server.call("aggregate", { org: "demo", collection: "items", pipeline: '[{"$out":"items"}]' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not allowed in read-only mode/);
  assert.deepEqual(calls, []);
});

test("aggregate keeps an explicit $limit", async () => {
  const { server, pipelines } = setup("demo.items");
  await server.call("aggregate", { org: "demo", collection: "items", pipeline: '[{"$limit":2}]' });
  assert.deepEqual(pipelines[0], [{ $limit: 2 }]);
});

test("aggregate rejects invalid JSON and empty pipelines", async () => {
  const { server } = setup("demo.items");
  assert.equal((await server.call("aggregate", { org: "demo", collection: "items", pipeline: "{" })).isError, true);
  assert.equal((await server.call("aggregate", { org: "demo", collection: "items", pipeline: "[]" })).isError, true);
});

test("find_documents, count_documents and distinct_values reject invalid filter JSON", async () => {
  const { server } = setup("demo.items");
  for (const [tool, extra] of [["find_documents", {}], ["count_documents", {}], ["distinct_values", { field: "f" }]]) {
    const result = await server.call(tool, { org: "demo", collection: "items", filter: "{", ...extra });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Invalid JSON for filter/);
  }
});

test("find_documents accepts projection, sort and limit", async () => {
  const { server } = setup("demo.items");
  const ok = await server.call("find_documents", {
    org: "demo",
    collection: "items",
    filter: "{}",
    projection: '{"a":1}',
    sort: '{"a":-1}',
    limit: 5,
  });
  assert.equal(ok.isError, undefined);
  const badProjection = await server.call("find_documents", { org: "demo", collection: "items", filter: "{}", projection: "{" });
  assert.match(badProjection.content[0].text, /Invalid JSON for projection/);
  const badSort = await server.call("find_documents", { org: "demo", collection: "items", filter: "{}", sort: "{" });
  assert.match(badSort.content[0].text, /Invalid JSON for sort/);
});

test("unknown organization is reported by collection tools", async () => {
  const { server } = setup("demo.items");
  const result = await server.call("get_indexes", { org: "zzz", collection: "items" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Organization "zzz" not found/);
});

test("without an allowlist every tool behaves as before", async () => {
  const { server, calls } = setup(undefined);
  const databases = parseText(await server.call("list_databases", { org: "demo" })).map((db) => db.name);
  assert.deepEqual(databases, ["demo", "other", "hidden"]);
  const collections = parseText(await server.call("list_collections", { org: "demo", database: "hidden" })).map((col) => col.name);
  assert.deepEqual(collections, ["x"]);
  const stats = parseText(await server.call("get_collection_stats", { org: "demo" }));
  assert.deepEqual(stats.map((item) => item.collection), ["items", "secrets", "a.b"]);
  for (const [tool, extra] of COLLECTION_TOOLS) {
    const result = await server.call(tool, { org: "demo", database: "hidden", collection: "x", filter: "{}", ...extra });
    assert.equal(result.isError, undefined, tool);
  }
  const aggregate = await server.call("aggregate", {
    org: "demo",
    collection: "items",
    pipeline: '[{"$lookup":{"from":"anything","as":"t"}}]',
  });
  assert.equal(aggregate.isError, undefined);
  assert.ok(calls.includes("aggregate:demo.items"));
});

test("without an allowlist list_organizations output is unchanged", async () => {
  const { manager } = makeManager([org("demo")]);
  const server = makeFakeServer();
  registerTools(server, manager, 1000);
  assert.deepEqual(parseText(await server.call("list_organizations")), [
    { key: "demo", label: "demo", default_database: "demo", connected: true },
  ]);
});
