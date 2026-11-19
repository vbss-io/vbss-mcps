import test from "node:test";
import assert from "node:assert/strict";
import { registerTools } from "../src/tools.js";
import { collectSourceHealth, collectSourceSnapshot, CONTRACT_VERSION } from "../src/source.js";
import { hasMetrics } from "../src/source-tools.js";
import { parseMetricsDefinition } from "../src/metrics.js";
import { makeManager, makeFakeServer, parseText, org } from "./helpers.js";

const NOW = new Date("2026-11-18T12:00:00Z");

const METRICS = parseMetricsDefinition(
  JSON.stringify({
    metrics: [
      {
        name: "orders_revenue",
        unit: "BRL",
        database: "shop",
        collection: "orders",
        dateField: "createdAt",
        valueExpr: "$total",
        match: { status: "paid" },
        dimensions: ["plan"],
        project: "storefront",
        granularity: "month",
      },
      {
        name: "signups",
        unit: "count",
        database: "shop",
        collection: "users",
        dateField: "createdAt",
        granularity: "day",
      },
    ],
  }),
  "MONGO_DEMO_METRICS_FILE"
);

const ORDER_ROWS = [
  { _id: { period: "2026-09", d0: "pro" }, value: 100 },
  { _id: { period: "2026-10", d0: "pro" }, value: 150.5 },
  { _id: { period: "2026-11", d0: "pro" }, value: 20 },
  { _id: { period: "2026-10", d0: "free" }, value: { toString: () => "7" } },
  { _id: { period: "2026-10" }, value: 3 },
];

const USER_ROWS = [{ _id: { period: "2026-11-17" }, value: 4 }];

function isGroup(pipeline) {
  return pipeline.some((stage) => "$group" in stage);
}

function result(options = {}) {
  return (pipeline, db, collection) => {
    if (pipeline.some((stage) => "$count" in stage)) {
      return options.distinct ? options.distinct(collection) : [{ distinct: 3 }];
    }
    if (isGroup(pipeline)) {
      if (options.rows && options.rows[collection]) return options.rows[collection];
      return collection === "orders" ? ORDER_ROWS : USER_ROWS;
    }
    if (options.boundary) return options.boundary(collection);
    return [{ value: "2026-11-17T10:00:00.000Z" }];
  };
}

function setup({ allow = "shop", metrics = METRICS, orgOptions = {}, managerOptions = {}, source = {}, maxDocs = 1000 } = {}) {
  const { manager, calls, pipelines, aggregateOptions } = makeManager(
    [org("demo", allow === false ? undefined : allow, { metrics, ...orgOptions })],
    { aggregateResult: result(managerOptions), ...managerOptions }
  );
  const server = makeFakeServer();
  registerTools(server, manager, maxDocs, { now: () => NOW, ...source });
  return { server, manager, calls, pipelines, aggregateOptions };
}

test("source tools are registered only when a metrics file is configured", () => {
  const withMetrics = setup();
  assert.equal(withMetrics.server.tools.has("source_health"), true);
  assert.equal(withMetrics.server.tools.has("source_snapshot"), true);
  assert.equal(hasMetrics(withMetrics.manager), true);

  const without = makeManager([org("demo", "shop", { metrics: null }), org("plain")]);
  const server = makeFakeServer();
  registerTools(server, without.manager, 1000);
  assert.equal(server.tools.has("source_health"), false);
  assert.equal(server.tools.has("source_snapshot"), false);
  assert.equal(server.tools.size, 11);
  assert.equal(hasMetrics(without.manager), false);
});

test("source_snapshot sends one aggregation per metric with the expected pipelines", async () => {
  const { server, pipelines, aggregateOptions } = setup();
  await server.call("source_snapshot", { from: "2026-09-01", to: "2026-11-18" });
  assert.equal(pipelines.length, 2);
  const [orders, users] = pipelines;
  assert.deepEqual(orders[0].$match.$and[1], { status: "paid" });
  assert.deepEqual(orders[0].$match.$and[0].$or[0].createdAt, {
    $gte: new Date("2026-09-01T00:00:00Z"),
    $lt: new Date("2026-11-19T00:00:00Z"),
  });
  assert.deepEqual(orders[0].$match.$and[0].$or[1].createdAt, { $gte: "2026-09-01", $lt: "2026-11-19" });
  assert.equal(orders[1].$group._id.period.$dateToString.format, "%Y-%m");
  assert.equal(orders[1].$group._id.period.$dateToString.timezone, "UTC");
  assert.deepEqual(orders[1].$group._id.d0, "$plan");
  assert.deepEqual(orders[1].$group.value, { $sum: "$total" });
  assert.equal(orders[3].$limit, 1001);
  assert.equal(users[0].$match.$or.length, 2);
  assert.equal(users[1].$group._id.period.$dateToString.format, "%Y-%m-%d");
  assert.deepEqual(users[1].$group.value, { $sum: 1 });
  assert.equal(
    pipelines.every((pipeline) => pipeline.every((stage) => !("$out" in stage) && !("$merge" in stage))),
    true
  );
  assert.deepEqual(aggregateOptions, [{ maxTimeMS: 60000 }, { maxTimeMS: 60000 }]);
});

test("source_snapshot honours MONGO_TIMEZONE for the day boundaries and for today", async () => {
  const { server, pipelines } = setup({
    source: { timezone: "America/Sao_Paulo", now: () => new Date("2026-11-19T01:00:00Z") },
  });
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(pipelines[0][1].$group._id.period.$dateToString.timezone, "America/Sao_Paulo");
  assert.deepEqual(pipelines[0][0].$match.$and[0].$or[0].createdAt.$gte, new Date("2026-11-01T03:00:00Z"));
  const signups = snapshot.series.find((series) => series.metric === "signups");
  const day = signups.points.find((point) => point.from === "2026-11-17");
  assert.equal(day.completeness, "partial");
});

test("source_snapshot output follows the contract: aggregates, completeness, nulls and dimensions", async () => {
  const { server } = setup();
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-09-01", to: "2026-11-18" }));
  assert.equal(snapshot.contractVersion, CONTRACT_VERSION);
  assert.match(snapshot.revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(snapshot.period, { from: "2026-09-01", to: "2026-11-18" });
  assert.equal(snapshot.generatedAt, NOW.toISOString());
  assert.equal(snapshot.rawRef, null);
  assert.deepEqual(snapshot.notes, []);
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "contractVersion",
    "generatedAt",
    "notes",
    "period",
    "rawRef",
    "revision",
    "series",
  ]);

  const labels = snapshot.series.map((series) => `${series.metric}:${JSON.stringify(series.dimensions)}`);
  assert.deepEqual(labels, [
    'orders_revenue:{"plan":"free","project":"storefront"}',
    'orders_revenue:{"plan":"pro","project":"storefront"}',
    'orders_revenue:{"plan":"unknown","project":"storefront"}',
    'signups:{}',
  ]);

  const pro = snapshot.series[1];
  assert.equal(pro.unit, "BRL");
  assert.deepEqual(pro.points, [
    { from: "2026-09-01", to: "2026-09-30", value: 100, completeness: "complete" },
    { from: "2026-10-01", to: "2026-10-31", value: 150.5, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 20, completeness: "partial" },
  ]);
  const free = snapshot.series[0];
  assert.deepEqual(free.points, [
    { from: "2026-09-01", to: "2026-09-30", value: null, completeness: "unknown" },
    { from: "2026-10-01", to: "2026-10-31", value: 7, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: null, completeness: "unknown" },
  ]);

  const signups = snapshot.series[3];
  assert.equal(signups.points.length, 79);
  assert.equal(signups.points.every((point) => point.value === null || point.value === 4), true);
  const byFrom = Object.fromEntries(signups.points.map((point) => [point.from, point]));
  assert.deepEqual(byFrom["2026-11-17"], { from: "2026-11-17", to: "2026-11-17", value: 4, completeness: "partial" });
  assert.deepEqual(byFrom["2026-11-10"], { from: "2026-11-10", to: "2026-11-10", value: null, completeness: "unknown" });
  assert.equal(JSON.stringify(snapshot).includes("zero"), false);
  assert.equal(
    snapshot.series.flatMap((series) => series.points).some((point) => point.value === 0),
    false
  );
});

test("source_snapshot revision is the hash of the rows and ignores time", async () => {
  const first = parseText(await setup().server.call("source_snapshot", { from: "2026-09-01", to: "2026-11-18" }));
  const later = parseText(
    await setup({ source: { now: () => new Date("2026-11-18T20:00:00Z") } }).server.call("source_snapshot", {
      from: "2026-09-01",
      to: "2026-11-18",
    })
  );
  assert.equal(first.revision, later.revision);
  assert.notEqual(first.generatedAt, later.generatedAt);

  const changed = parseText(
    await setup({
      managerOptions: { rows: { orders: [{ _id: { period: "2026-10", d0: "pro" }, value: 151 }] } },
    }).server.call("source_snapshot", { from: "2026-09-01", to: "2026-11-18" })
  );
  assert.notEqual(first.revision, changed.revision);
});

test("source_snapshot reports empty metrics as unknown with a note", async () => {
  const { server } = setup({ managerOptions: { rows: { orders: [], users: [] } } });
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(snapshot.series.length, 2);
  assert.deepEqual(snapshot.series[0].dimensions, { plan: "*", project: "storefront" });
  assert.deepEqual(snapshot.series[0].points, [
    { from: "2026-11-01", to: "2026-11-18", value: null, completeness: "unknown" },
  ]);
  assert.deepEqual(snapshot.notes, [
    "orders_revenue@storefront: no data returned for the period",
    "signups: no data returned for the period",
  ]);
});

test("source_snapshot ignores unreadable groups and truncates oversized results", async () => {
  const rows = [
    { _id: { period: null, d0: "pro" }, value: 1 },
    { _id: { period: "2025-01", d0: "pro" }, value: 1 },
    { _id: { period: "2026-11", d0: "pro" }, value: "abc" },
    { _id: { period: "2026-11", d0: "pro" }, value: 5 },
    { _id: { period: "2026-11", d0: "free" }, value: 6 },
  ];
  const { server } = setup({ managerOptions: { rows: { orders: rows, users: [] } }, maxDocs: 4 });
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assert.match(snapshot.notes.join("|"), /orders_revenue@storefront: more than 4 groups returned, the result was truncated/);
  assert.match(snapshot.notes.join("|"), /orders_revenue@storefront: 3 group\(s\) ignored/);
  const pro = snapshot.series.find((series) => series.dimensions.plan === "pro");
  assert.deepEqual(pro.points, [{ from: "2026-11-01", to: "2026-11-18", value: 5, completeness: "partial" }]);
});

test("source_snapshot accumulates duplicated groups of the same period", async () => {
  const rows = [
    { _id: { period: "2026-11", d0: "pro" }, value: 5 },
    { _id: { period: "2026-11", d0: "pro" }, value: 6 },
  ];
  const { server } = setup({ managerOptions: { rows: { orders: rows, users: [] } } });
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(snapshot.series[0].points[0].value, 11);
});

test("source_snapshot never queries a metric outside the allowlist and reports it", async () => {
  const { server, calls, pipelines } = setup({ allow: "shop.orders" });
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-09-01", to: "2026-11-18" }));
  assert.deepEqual(calls.filter((entry) => entry.startsWith("aggregate:")), ["aggregate:shop.orders"]);
  assert.equal(pipelines.length, 1);
  assert.deepEqual(snapshot.notes, [
    'demo/signups: Collection "shop.users" is not allowed by MONGO_DEMO_ALLOW',
  ]);
  const signups = snapshot.series.find((series) => series.metric === "signups");
  assert.equal(signups.points.every((point) => point.value === null && point.completeness === "unknown"), true);
  const revisionWith = snapshot.revision;
  const revisionFull = parseText(await setup().server.call("source_snapshot", { from: "2026-09-01", to: "2026-11-18" })).revision;
  assert.notEqual(revisionWith, revisionFull);
});

test("source_snapshot rejects every metric when the database is not allowed", async () => {
  const { server, calls } = setup({ allow: "other" });
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assert.equal(snapshot.notes.length, 2);
  assert.equal(calls.some((entry) => entry.startsWith("aggregate:")), false);
});

test("source_snapshot turns a failing aggregation into a note and an unknown series", async () => {
  const { server } = setup({
    managerOptions: { aggregateError: (pipeline, db, collection) => (collection === "users" ? new Error("boom") : null) },
  });
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-09-01", to: "2026-11-18" }));
  assert.deepEqual(snapshot.notes, ["demo/signups: boom"]);
  assert.equal(snapshot.series.find((series) => series.metric === "signups").points[0].value, null);
});

test("source_snapshot rejects invalid ranges", async () => {
  const { server, calls } = setup();
  const badDate = await server.call("source_snapshot", { from: "yesterday", to: "2026-11-18" });
  assert.equal(badDate.isError, true);
  assert.match(badDate.content[0].text, /from must be an ISO date/);
  const reversed = await server.call("source_snapshot", { from: "2026-11-18", to: "2026-11-01" });
  assert.equal(reversed.isError, true);
  assert.match(reversed.content[0].text, /must not be before from/);
  assert.deepEqual(calls, []);
});

test("source_health reports connectivity, coverage and latest data per metric", async () => {
  const { server, pipelines } = setup();
  const health = parseText(await server.call("source_health"));
  assert.equal(health.contractVersion, 1);
  assert.equal(health.ok, true);
  assert.equal(health.checkedAt, NOW.toISOString());
  assert.deepEqual(health.credential, { state: "valid", expiresAt: null });
  assert.deepEqual(health.coverage, { from: null, to: "2026-11-17T10:00:00.000Z" });
  assert.equal(health.latestDataAt, "2026-11-17T10:00:00.000Z");
  assert.deepEqual(health.problems, []);
  assert.equal(health.details["demo.connected"], true);
  assert.equal(health.details["demo.metrics"], 2);
  assert.equal(health.details["demo.organizationCount"], undefined);
  assert.equal(health.details.organizationCount, 1);
  assert.equal(health.details["demo.orders_revenue@storefront.ok"], true);
  assert.equal(health.details["demo.signups.latestDataAt"], "2026-11-17T10:00:00.000Z");
  assert.equal(health.details["demo.orders_revenue@storefront.earliestDataAt"], null);
  assert.equal(pipelines.length, 3);
  assert.equal(pipelines.every((pipeline) => pipeline.some((stage) => "$limit" in stage)), true);
});

test("source_health handles empty collections and unreadable boundary values", async () => {
  const { server } = setup({
    managerOptions: { boundary: (collection) => (collection === "orders" ? [] : [{ value: 12 }]) },
  });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.ok, true);
  assert.deepEqual(health.coverage, { from: null, to: null });
  assert.equal(health.latestDataAt, null);
  assert.equal(health.details["demo.orders_revenue@storefront.latestDataAt"], null);
});

test("source_health flags a metric outside the allowlist as a problem without querying it", async () => {
  const { server, calls } = setup({ allow: "shop.orders" });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.ok, false);
  assert.deepEqual(health.problems, ['demo/signups: Collection "shop.users" is not allowed by MONGO_DEMO_ALLOW']);
  assert.equal(health.details["demo.signups.ok"], false);
  assert.equal(health.details["demo.orders_revenue@storefront.ok"], true);
  assert.equal(calls.filter((entry) => entry === "aggregate:shop.users").length, 0);
  assert.equal(calls.filter((entry) => entry === "aggregate:shop.orders").length, 2);
});

test("source_health reports a failing connection as unknown and skips the queries", async () => {
  const { server, calls } = setup({ managerOptions: { pingError: "connect ECONNREFUSED" } });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
  assert.deepEqual(health.problems, ["demo: connection failed: connect ECONNREFUSED"]);
  assert.equal(health.details["demo.connected"], false);
  assert.equal(health.details["demo.signups.error"], "skipped: connection failed");
  assert.equal(calls.some((entry) => entry.startsWith("aggregate:")), false);
});

test("source_health reports rejected credentials as expired", async () => {
  const { server } = setup({ managerOptions: { pingError: "Authentication failed." } });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.credential.state, "expired");
});

test("source_health reports a failing metric query as a problem", async () => {
  const { server } = setup({
    managerOptions: { aggregateError: (pipeline, db, collection) => (collection === "orders" ? new Error("no index") : null) },
  });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.ok, false);
  assert.deepEqual(health.problems, ["demo/orders_revenue@storefront: no index"]);
  assert.equal(health.details["demo.orders_revenue@storefront.error"], "no index");
  assert.equal(health.details["demo.signups.ok"], true);
});

test("source tools only cover organizations that declare metrics", async () => {
  const { manager } = makeManager([org("plain"), org("demo", undefined, { metrics: METRICS })], {
    aggregateResult: result(),
  });
  const health = await collectSourceHealth(manager, NOW);
  assert.equal(health.details.organizationCount, 1);
  assert.equal(health.details["plain.connected"], undefined);
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-09-01", to: "2026-11-18" }, { now: NOW });
  assert.equal(snapshot.series.length, 4);
});

test("source_health returns a tool error when the manager fails unexpectedly", async () => {
  const { server, manager } = setup();
  manager.getOrganizations = () => {
    throw new Error("registry down");
  };
  const health = await server.call("source_health");
  assert.equal(health.isError, true);
  assert.match(health.content[0].text, /registry down/);
  const snapshot = await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" });
  assert.equal(snapshot.isError, true);
});

test("source tools default to the system clock", async () => {
  const { manager } = makeManager([org("demo", "shop", { metrics: METRICS })], { aggregateResult: result() });
  const server = makeFakeServer();
  registerTools(server, manager, 1000);
  const before = Date.now();
  const health = parseText(await server.call("source_health"));
  assert.equal(Date.parse(health.checkedAt) >= before, true);
});

const FULL = { from: "2026-09-01", to: "2026-11-18" };

async function snapshotWith({ metrics, rows, orgKey = "demo", range = FULL, maxDocs = 1000 }) {
  const { manager } = makeManager([org(orgKey, "shop", { metrics })], {
    aggregateResult: result({ rows }),
  });
  return collectSourceSnapshot(manager, range, { now: NOW, maxRows: maxDocs });
}

function define(overrides = {}) {
  return parseMetricsDefinition(
    JSON.stringify({
      metrics: [
        {
          name: "orders",
          unit: "count",
          database: "shop",
          collection: "orders",
          dateField: "createdAt",
          dimensions: ["plan"],
          granularity: "month",
          ...overrides,
        },
      ],
    }),
    "MONGO_DEMO_METRICS_FILE"
  );
}

function planRows(count, period = "2026-10", value = 1) {
  return Array.from({ length: count }, (item, index) => ({ _id: { period, d0: `plan-${index}` }, value }));
}

test("source_snapshot allows exactly maxDistinct dimension combinations and refuses one more", async () => {
  const metrics = define({ maxDistinct: 3 });
  const allowed = await snapshotWith({ metrics, rows: { orders: planRows(3) } });
  assert.equal(allowed.series.length, 3);
  assert.deepEqual(
    allowed.series.map((series) => series.dimensions.plan),
    ["plan-0", "plan-1", "plan-2"]
  );
  assert.deepEqual(allowed.notes, []);

  const refused = await snapshotWith({ metrics, rows: { orders: planRows(4) } });
  assert.equal(refused.series.length, 1);
  assert.deepEqual(refused.series[0].dimensions, { plan: "*" });
  assert.equal(
    refused.series[0].points.every((point) => point.value === null && point.completeness === "unknown"),
    true
  );
  assert.deepEqual(refused.notes, [
    "demo/orders: dimension too granular (more than 3 distinct values of plan in the window, maxDistinct is 3); no dimension values emitted",
  ]);
  const serialized = JSON.stringify(refused);
  for (let index = 0; index < 4; index += 1) assert.equal(serialized.includes(`plan-${index}`), false);
});

test("source_snapshot counts combinations across periods and over several dimensions", async () => {
  const metrics = define({ maxDistinct: 4, dimensions: ["plan", "region"] });
  const rows = [
    { _id: { period: "2026-09", d0: "a", d1: "x" }, value: 1 },
    { _id: { period: "2026-10", d0: "a", d1: "x" }, value: 1 },
    { _id: { period: "2026-10", d0: "a", d1: "y" }, value: 1 },
    { _id: { period: "2026-10", d0: "b", d1: "x" }, value: 1 },
    { _id: { period: "2026-11", d0: "b", d1: "y" }, value: 1 },
  ];
  const ok = await snapshotWith({ metrics, rows: { orders: rows } });
  assert.equal(ok.series.length, 4);
  const refused = await snapshotWith({
    metrics,
    rows: { orders: [...rows, { _id: { period: "2026-11", d0: "c", d1: "z" }, value: 1 }] },
  });
  assert.equal(refused.series.length, 1);
  assert.deepEqual(refused.series[0].dimensions, { plan: "*", region: "*" });
  assert.match(refused.notes[0], /dimension too granular/);
});

test("source_snapshot never applies the cap to metrics without dimensions", async () => {
  const metrics = define({ dimensions: [], maxDistinct: 1 });
  const rows = [
    { _id: { period: "2026-09" }, value: 1 },
    { _id: { period: "2026-10" }, value: 2 },
  ];
  const snapshot = await snapshotWith({ metrics, rows: { orders: rows } });
  assert.deepEqual(snapshot.notes, []);
  assert.equal(snapshot.series.length, 1);
});

test("source_snapshot converts dimension values to strings and truncates them to 64 characters", async () => {
  const long = "x".repeat(200);
  const rows = [
    { _id: { period: "2026-10", d0: long }, value: 1 },
    { _id: { period: "2026-10", d0: 42 }, value: 2 },
    { _id: { period: "2026-10", d0: true }, value: 3 },
    { _id: { period: "2026-10", d0: "y".repeat(64) }, value: 4 },
    { _id: { period: "2026-10", d0: null }, value: 5 },
  ];
  const snapshot = await snapshotWith({ metrics: define(), rows: { orders: rows } });
  const values = snapshot.series.map((series) => series.dimensions.plan).sort();
  assert.deepEqual(values, ["42", "true", "unknown", "x".repeat(64), "y".repeat(64)]);
  assert.equal(values.every((value) => typeof value === "string" && value.length <= 64), true);
  assert.equal(JSON.stringify(snapshot).includes("x".repeat(65)), false);
});

test("source_snapshot merges values that collide after truncation instead of exposing the long text", async () => {
  const rows = [
    { _id: { period: "2026-10", d0: `${"z".repeat(64)}A` }, value: 1 },
    { _id: { period: "2026-10", d0: `${"z".repeat(64)}B` }, value: 2 },
  ];
  const snapshot = await snapshotWith({ metrics: define(), rows: { orders: rows } });
  assert.equal(snapshot.series.length, 1);
  assert.equal(snapshot.series[0].points.find((point) => point.from === "2026-10-01").value, 3);
});

test("source_snapshot never cuts a surrogate pair in half when truncating", async () => {
  const rows = [{ _id: { period: "2026-10", d0: `${"a".repeat(63)}\u{1F600}` }, value: 1 }];
  const snapshot = await snapshotWith({ metrics: define(), rows: { orders: rows } });
  assert.equal(snapshot.series[0].dimensions.plan, "a".repeat(63));
});

test("source_snapshot revision covers the organization, the unit and the requested period", async () => {
  const rows = { orders: planRows(1) };
  const baseline = await snapshotWith({ metrics: define(), rows });
  const sameAgain = await snapshotWith({ metrics: define(), rows });
  assert.equal(baseline.revision, sameAgain.revision);
  const otherUnit = await snapshotWith({ metrics: define({ unit: "BRL" }), rows });
  assert.notEqual(baseline.revision, otherUnit.revision);
  const otherOrg = await snapshotWith({ metrics: define(), rows, orgKey: "other" });
  assert.notEqual(baseline.revision, otherOrg.revision);
  const otherPeriod = await snapshotWith({ metrics: define(), rows, range: { from: "2026-08-01", to: "2026-11-18" } });
  assert.notEqual(baseline.revision, otherPeriod.revision);
});

test("source_snapshot revision changes when a metric becomes too granular", async () => {
  const metrics = define({ maxDistinct: 3 });
  const ok = await snapshotWith({ metrics, rows: { orders: planRows(3) } });
  const refused = await snapshotWith({ metrics, rows: { orders: planRows(4) } });
  const refusedAgain = await snapshotWith({ metrics, rows: { orders: planRows(5) } });
  assert.notEqual(ok.revision, refused.revision);
  assert.equal(refused.revision, refusedAgain.revision);
});

test("source_health sends only bounded queries: a date window before any sort, a limit and maxTimeMS", async () => {
  const { server, pipelines, aggregateOptions } = setup();
  await server.call("source_health");
  assert.equal(pipelines.length, 3);
  for (const pipeline of pipelines) {
    const first = pipeline[0];
    assert.equal("$match" in first, true);
    assert.equal(JSON.stringify(first).includes("$ne"), false);
    const condition = first.$match.$or ?? first.$match.$and[0].$or;
    assert.deepEqual(condition[1].createdAt, { $gte: "2026-08-20", $lt: "2026-11-20" });
    const sortIndex = pipeline.findIndex((stage) => "$sort" in stage);
    assert.equal(sortIndex === -1 || sortIndex > 0, true);
    assert.equal(pipeline.some((stage) => "$limit" in stage), true);
  }
  assert.equal(aggregateOptions.length, 3);
  assert.equal(aggregateOptions.every((options) => Number.isInteger(options.maxTimeMS) && options.maxTimeMS > 0), true);
});

test("source_health honours the zone for the date window", async () => {
  const { server, pipelines } = setup({
    source: { timezone: "America/Sao_Paulo", now: () => new Date("2026-11-19T01:00:00Z") },
  });
  await server.call("source_health");
  const latest = pipelines.find((pipeline) => pipeline.some((stage) => "$sort" in stage));
  assert.deepEqual(latest[0].$match.$or[0].createdAt.$gte, new Date("2026-08-20T03:00:00Z"));
});

test("source_health flags a metric whose dimensions exceed maxDistinct as a problem", async () => {
  const metrics = define({ maxDistinct: 3 });
  const { manager, pipelines } = makeManager([org("demo", "shop", { metrics })], {
    aggregateResult: result({ distinct: () => [{ distinct: 4 }] }),
  });
  const health = await collectSourceHealth(manager, NOW);
  assert.equal(health.ok, false);
  assert.deepEqual(health.problems, [
    "demo/orders: dimension too granular (more than 3 distinct values of plan in the last 90 days, maxDistinct is 3)",
  ]);
  assert.equal(health.details["demo.orders.dimensionsOk"], false);
  assert.equal(pipelines.length, 2);

  const exact = makeManager([org("demo", "shop", { metrics })], {
    aggregateResult: result({ distinct: () => [{ distinct: 3 }] }),
  });
  assert.equal((await collectSourceHealth(exact.manager, NOW)).ok, true);

  const empty = makeManager([org("demo", "shop", { metrics })], { aggregateResult: result({ distinct: () => [] }) });
  const emptyHealth = await collectSourceHealth(empty.manager, NOW);
  assert.equal(emptyHealth.ok, true);
  assert.equal(emptyHealth.details["demo.orders.dimensionsOk"], true);

  const without = makeManager([org("demo", "shop", { metrics: define({ dimensions: [] }) })], {
    aggregateResult: result(),
  });
  await collectSourceHealth(without.manager, NOW);
  assert.equal(without.pipelines.length, 1);
});

test("source_health flags metrics without an allowlist but still runs them", async () => {
  const { server, pipelines } = setup({ allow: false });
  const health = parseText(await server.call("source_health"));
  assert.equal(health.ok, false);
  assert.deepEqual(health.problems, ["demo: no allowlist: metrics may read any database"]);
  assert.equal(health.details["demo.allowlistActive"], false);
  assert.equal(health.details["demo.signups.ok"], true);
  assert.equal(pipelines.length, 3);

  const withList = parseText(await setup().server.call("source_health"));
  assert.equal(withList.details["demo.allowlistActive"], true);
  assert.deepEqual(withList.problems, []);
});
