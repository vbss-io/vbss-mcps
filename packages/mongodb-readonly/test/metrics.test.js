import test from "node:test";
import assert from "node:assert/strict";
import {
  parseMetricsDefinition,
  loadMetricsFile,
  assertUniqueAcrossOrganizations,
  buildMetricPipeline,
  buildBoundaryPipeline,
  guardMetric,
  metricKey,
} from "../src/metrics.js";
import { parseAllowlist } from "../src/allowlist.js";

const ENV = "MONGO_DEMO_METRICS_FILE";

function base(overrides = {}) {
  return {
    name: "orders",
    unit: "count",
    database: "shop",
    collection: "orders",
    dateField: "createdAt",
    granularity: "month",
    ...overrides,
  };
}

function parse(metrics) {
  return parseMetricsDefinition(JSON.stringify({ metrics }), ENV);
}

test("parseMetricsDefinition applies defaults and keeps optional fields", () => {
  const [metric] = parse([
    base({ valueExpr: "$total", match: { status: "paid" }, dimensions: ["plan"], project: "storefront" }),
  ]);
  assert.deepEqual(metric, {
    name: "orders",
    unit: "count",
    database: "shop",
    collection: "orders",
    dateField: "createdAt",
    granularity: "month",
    valueExpr: "$total",
    match: { status: "paid" },
    dimensions: ["plan"],
    project: "storefront",
  });
  assert.deepEqual(parse([base()])[0].dimensions, []);
});

test("parseMetricsDefinition rejects invalid JSON naming the variable", () => {
  assert.throws(() => parseMetricsDefinition("{", ENV), /MONGO_DEMO_METRICS_FILE is not valid JSON/);
});

test("parseMetricsDefinition reports the failing path", () => {
  const cases = [
    [{}, /metrics: Required/],
    [{ metrics: [] }, /metrics: Array must contain at least 1/],
    [{ metrics: [base({ granularity: "week" })] }, /metrics\.0\.granularity/],
    [{ metrics: [base({ unit: "" })] }, /metrics\.0\.unit/],
    [{ metrics: [{ ...base(), database: undefined }] }, /metrics\.0\.database: Required/],
    [{ metrics: [base({ dateField: "$createdAt" })] }, /metrics\.0\.dateField: must be a plain field path/],
    [{ metrics: [base({ dimensions: ["a b"] })] }, /metrics\.0\.dimensions\.0/],
    [{ metrics: [base({ extra: 1 })] }, /Unrecognized key/],
    [{ metrics: [base({ valueExpr: null })] }, /metrics\.0\.valueExpr/],
    [{ metrics: [base({ match: [] })] }, /metrics\.0\.match/],
    [{ other: 1, metrics: [base()] }, /Unrecognized key/],
  ];
  for (const [value, pattern] of cases) {
    assert.throws(() => parseMetricsDefinition(JSON.stringify(value), ENV), (error) => {
      assert.match(error.message, /Invalid metrics definition in MONGO_DEMO_METRICS_FILE/);
      assert.match(error.message, pattern);
      return true;
    });
  }
});

test("parseMetricsDefinition reports a non-object root", () => {
  assert.throws(() => parseMetricsDefinition("[]", ENV), /\(root\)/);
});

test("parseMetricsDefinition rejects duplicates and script operators", () => {
  assert.throws(() => parse([base(), base()]), /metrics\.1: duplicate metric "orders"/);
  assert.throws(() => parse([base({ project: "a" }), base({ project: "a" })]), /duplicate metric "orders@a"/);
  assert.equal(parse([base({ project: "a" }), base({ project: "b" })]).length, 2);
  assert.throws(() => parse([base({ dimensions: ["plan", "plan"] })]), /duplicate dimension/);
  assert.throws(
    () => parse([base({ match: { $where: "this.a > 1" } })]),
    /metrics\.0\.match: operator \$where is not allowed/
  );
  assert.throws(
    () => parse([base({ valueExpr: { $sum: [{ $function: { body: "x", args: [], lang: "js" } }] } })]),
    /metrics\.0\.valueExpr: operator \$function is not allowed/
  );
  assert.throws(() => parse([base({ match: { $and: [{ a: { $accumulator: {} } }] } })]), /\$accumulator/);
  assert.equal(parse([base({ match: { $and: [{ a: 1 }, { b: { $gt: 2 } }], c: null } })]).length, 1);
});

test("metricKey includes the project when set", () => {
  assert.equal(metricKey(base()), "orders");
  assert.equal(metricKey(base({ project: "x" })), "orders@x");
});

test("loadMetricsFile returns null when unset and reads through the injected reader", () => {
  assert.equal(loadMetricsFile(undefined, ENV), null);
  assert.equal(loadMetricsFile("  ", ENV), null);
  let requested;
  const metrics = loadMetricsFile(" metrics.json ", ENV, (path, encoding) => {
    requested = [path, encoding];
    return JSON.stringify({ metrics: [base()] });
  });
  assert.equal(metrics.length, 1);
  assert.match(requested[0], /metrics\.json$/);
  assert.equal(requested[1], "utf8");
});

test("loadMetricsFile wraps read errors with the variable name", () => {
  assert.throws(
    () =>
      loadMetricsFile("missing.json", ENV, () => {
        throw new Error("ENOENT");
      }),
    /Cannot read MONGO_DEMO_METRICS_FILE "missing.json": ENOENT/
  );
});

test("assertUniqueAcrossOrganizations rejects colliding series and accepts distinct ones", () => {
  const orgs = new Map([
    ["a", { metrics: [base()] }],
    ["b", { metrics: [base({ project: "x" })] }],
    ["c", { metrics: null }],
  ]);
  assert.doesNotThrow(() => assertUniqueAcrossOrganizations(orgs));
  orgs.set("d", { metrics: [base()] });
  assert.throws(() => assertUniqueAcrossOrganizations(orgs), /Metric "orders" is defined by both "a" and "d"/);
  assert.doesNotThrow(() => assertUniqueAcrossOrganizations(new Map([["e", {}]])));
});

test("buildMetricPipeline without match, valueExpr or dimensions counts documents per period", () => {
  const pipeline = buildMetricPipeline(parse([base()])[0], { fromDay: "2026-09-01", toDay: "2026-11-18" }, "UTC", 10);
  assert.deepEqual(pipeline, [
    {
      $match: {
        $or: [
          { createdAt: { $gte: new Date("2026-09-01T00:00:00Z"), $lt: new Date("2026-11-19T00:00:00Z") } },
          { createdAt: { $gte: "2026-09-01T00:00:00.000Z", $lt: "2026-11-19T00:00:00.000Z" } },
        ],
      },
    },
    {
      $group: {
        _id: {
          period: {
            $dateToString: {
              format: "%Y-%m",
              date: { $convert: { input: "$createdAt", to: "date", onError: null, onNull: null } },
              timezone: "UTC",
              onNull: null,
            },
          },
        },
        value: { $sum: 1 },
      },
    },
    { $sort: { "_id.period": 1 } },
    { $limit: 11 },
  ]);
});

test("buildMetricPipeline combines match, valueExpr, dimensions and the zone", () => {
  const [metric] = parse([
    base({
      granularity: "day",
      valueExpr: { $multiply: ["$qty", "$price"] },
      match: { $or: [{ a: 1 }, { b: 2 }] },
      dimensions: ["plan", "buyer.country"],
    }),
  ]);
  const pipeline = buildMetricPipeline(metric, { fromDay: "2026-11-01", toDay: "2026-11-02" }, "America/Sao_Paulo", 5);
  assert.deepEqual(pipeline[0].$match.$and[1], { $or: [{ a: 1 }, { b: 2 }] });
  assert.deepEqual(pipeline[0].$match.$and[0].$or[0].createdAt, {
    $gte: new Date("2026-11-01T03:00:00Z"),
    $lt: new Date("2026-11-03T03:00:00Z"),
  });
  assert.equal(pipeline[1].$group._id.period.$dateToString.format, "%Y-%m-%d");
  assert.equal(pipeline[1].$group._id.period.$dateToString.timezone, "America/Sao_Paulo");
  assert.equal(pipeline[1].$group._id.d0, "$plan");
  assert.equal(pipeline[1].$group._id.d1, "$buyer.country");
  assert.deepEqual(pipeline[1].$group.value, { $sum: { $multiply: ["$qty", "$price"] } });
  assert.deepEqual(pipeline[2].$sort, { "_id.period": 1, "_id.d0": 1, "_id.d1": 1 });
  assert.equal(pipeline[3].$limit, 6);
});

test("buildMetricPipeline keeps a literal zero valueExpr", () => {
  const [metric] = parse([base({ valueExpr: 0 })]);
  const pipeline = buildMetricPipeline(metric, { fromDay: "2026-11-01", toDay: "2026-11-02" }, "UTC", 5);
  assert.deepEqual(pipeline[1].$group.value, { $sum: 0 });
});

test("buildBoundaryPipeline sorts by the date field and projects only the value", () => {
  assert.deepEqual(buildBoundaryPipeline(parse([base()])[0], -1), [
    { $match: { createdAt: { $ne: null } } },
    { $sort: { createdAt: -1 } },
    { $limit: 1 },
    { $project: { _id: 0, value: "$createdAt" } },
  ]);
});

test("guardMetric enforces the allowlist on collection and nested references", () => {
  const [metric] = parse([base()]);
  const pipeline = [{ $match: {} }];
  assert.doesNotThrow(() => guardMetric({ allowlist: null }, metric, pipeline));
  const allow = (value) => ({ allowlist: parseAllowlist(value, "MONGO_DEMO_ALLOW") });
  assert.doesNotThrow(() => guardMetric(allow("shop.orders"), metric, pipeline));
  assert.doesNotThrow(() => guardMetric(allow("shop"), metric, pipeline));
  assert.throws(
    () => guardMetric(allow("shop.users"), metric, pipeline),
    /shop\.orders" is not allowed by MONGO_DEMO_ALLOW/
  );
  assert.throws(() => guardMetric(allow("other"), metric, pipeline), /not allowed by MONGO_DEMO_ALLOW/);
  assert.throws(
    () =>
      guardMetric(allow("shop.orders"), metric, [
        { $lookup: { from: "users", localField: "a", foreignField: "b", as: "u" } },
      ]),
    /references "shop\.users" which is not allowed/
  );
  assert.throws(() => guardMetric({ allowlist: null }, metric, [{ $out: "x" }]), /not allowed in read-only mode/);
});
