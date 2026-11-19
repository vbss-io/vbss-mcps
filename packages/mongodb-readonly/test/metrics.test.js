import test from "node:test";
import assert from "node:assert/strict";
import {
  parseMetricsDefinition,
  loadMetricsFile,
  assertUniqueAcrossOrganizations,
  buildMetricPipeline,
  buildLatestPipeline,
  buildDistinctPipeline,
  buildRangeCondition,
  guardMetric,
  metricKey,
  overriddenDimensions,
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
    maxDistinct: 50,
    minGroupSize: 5,
    allowDimensions: [],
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
  assert.equal(parse([base({ project: "a" }), base({ project: "b", collection: "refunds" })]).length, 2);
  assert.throws(() => parse([base({ dimensions: ["plan", "plan"] })]), /duplicate dimension/);
  assert.throws(
    () => parse([base({ match: { $where: "this.a > 1" } })]),
    /metrics\.0\.match: operator \$where is not allowed/
  );
  assert.throws(
    () => parse([base({ valueExpr: { $add: [{ $function: { body: "x", args: [], lang: "js" } }] } })]),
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
          { createdAt: { $gte: "2026-09-01", $lt: "2026-11-19" } },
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
        count: { $sum: 1 },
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
  assert.deepEqual(pipeline[1].$group.count, { $sum: 1 });
  assert.deepEqual(pipeline[2].$sort, { "_id.period": 1, "_id.d0": 1, "_id.d1": 1 });
  assert.equal(pipeline[3].$limit, 6);
});

test("buildMetricPipeline compares ISO strings by local date prefix in the configured zone", () => {
  const [metric] = parse([base({ granularity: "day" })]);
  const pipeline = buildMetricPipeline(metric, { fromDay: "2026-11-01", toDay: "2026-11-02" }, "America/Sao_Paulo", 5);
  assert.deepEqual(pipeline[0].$match.$or[1], { createdAt: { $gte: "2026-11-01", $lt: "2026-11-03" } });
  assert.deepEqual(pipeline[0].$match.$or[0].createdAt, {
    $gte: new Date("2026-11-01T03:00:00Z"),
    $lt: new Date("2026-11-03T03:00:00Z"),
  });
  const condition = buildRangeCondition("createdAt", { fromDay: "2026-12-30", toDay: "2026-12-31" }, "UTC");
  assert.deepEqual(condition.$or[1], { createdAt: { $gte: "2026-12-30", $lt: "2027-01-01" } });
  const lower = "2026-11-01";
  const upper = "2026-11-03";
  const inRange = (text) => text >= lower && text < upper;
  assert.equal(inRange("2026-11-01"), true);
  assert.equal(inRange("2026-11-01T00:00:00.000Z"), true);
  assert.equal(inRange("2026-11-02T23:59:59.999Z"), true);
  assert.equal(inRange("2026-11-03T00:00:00.000Z"), false);
  assert.equal(inRange("2026-10-31T23:59:59.999Z"), false);
});

test("buildMetricPipeline keeps a literal zero valueExpr", () => {
  const [metric] = parse([base({ valueExpr: 0 })]);
  const pipeline = buildMetricPipeline(metric, { fromDay: "2026-11-01", toDay: "2026-11-02" }, "UTC", 5);
  assert.deepEqual(pipeline[1].$group.value, { $sum: 0 });
});

test("buildLatestPipeline matches a bounded date window before sorting and projects only the value", () => {
  const pipeline = buildLatestPipeline(parse([base()])[0], { fromDay: "2026-08-20", toDay: "2026-11-19" }, "UTC");
  assert.deepEqual(pipeline, [
    { $match: buildRangeCondition("createdAt", { fromDay: "2026-08-20", toDay: "2026-11-19" }, "UTC") },
    { $sort: { createdAt: -1 } },
    { $limit: 1 },
    { $project: { _id: 0, value: "$createdAt" } },
  ]);
  assert.deepEqual(pipeline[0].$match.$or[1], { createdAt: { $gte: "2026-08-20", $lt: "2026-11-20" } });
});

test("buildDistinctPipeline counts dimension combinations in the window up to the cap", () => {
  const [metric] = parse([base({ dimensions: ["plan", "buyer.country"], match: { status: "paid" }, maxDistinct: 7 })]);
  const pipeline = buildDistinctPipeline(metric, { fromDay: "2026-08-20", toDay: "2026-11-19" }, "UTC");
  assert.deepEqual(pipeline[0].$match.$and[1], { status: "paid" });
  assert.deepEqual(pipeline.slice(1), [
    { $group: { _id: { d0: "$plan", d1: "$buyer.country" } } },
    { $limit: 8 },
    { $count: "distinct" },
  ]);
});

test("dimension fields that look like identifiers or personal data are refused naming metric and field", () => {
  const refused = [
    "_id",
    "id",
    "userId",
    "orderID",
    "customer._id",
    "customer.Id",
    "email",
    "Email",
    "customerEmail",
    "mail",
    "password",
    "passwd",
    "passwordHash",
    "tokenhash",
    "hash",
    "apiToken",
    "secret",
    "salt",
    "phone",
    "telefone",
    "cpf",
    "cnpj",
    "document",
    "documentNumber",
    "address",
    "shipping.address.street",
    "endereco",
    "ip",
    "client.ip",
    "name",
    "customer.name",
    "nome",
    "username",
    "userName",
    "user",
    "owner.user.plan",
    "userid",
    "customerid",
    "uid",
    "customerIds",
    "customer_ids",
    "fullname",
    "fullName",
    "nickname",
    "nomecompleto",
    "documento",
    "mailbox",
    "ipv4",
    "ipv6",
    "clientIpv4",
    "clientIP",
    "client_ip",
    "senha",
    "celular",
    "birthDate",
    "birth_date",
    "nascimento",
    "dataNascimento",
    "guid",
  ];
  for (const field of refused) {
    assert.throws(() => parse([base({ dimensions: [field] })]), (error) => {
      assert.match(error.message, /Invalid metrics definition in MONGO_DEMO_METRICS_FILE/);
      assert.match(error.message, /metrics\.0\.dimensions/);
      assert.ok(error.message.includes(`"${field}"`), error.message);
      assert.match(error.message, /metric "orders"/);
      assert.match(error.message, /not allowed as a dimension/);
      return true;
    });
  }
  const accepted = [
    "plan",
    "status",
    "country",
    "buyer.country",
    "shipping.state",
    "planType",
    "payment.method",
    "description",
    "shipping",
    "tier",
    "channel",
    "region",
    "category",
    "ipsum",
    "tipo",
  ];
  for (const field of accepted) {
    assert.deepEqual(parse([base({ dimensions: [field] })])[0].dimensions, [field]);
  }
});

test("dimension refusal checks every dimension of the metric", () => {
  assert.throws(() => parse([base({ dimensions: ["plan", "customer.email"] })]), /"customer\.email"/);
});

test("project is a reserved dimension name in any case", () => {
  for (const field of ["project", "Project", "PROJECT"]) {
    assert.throws(() => parse([base({ dimensions: [field] })]), (error) => {
      assert.match(error.message, /metrics\.0\.dimensions/);
      assert.match(error.message, /"project" is a reserved dimension name/);
      assert.ok(error.message.includes(`"${field}"`));
      return true;
    });
  }
  assert.equal(parse([base({ dimensions: ["project.stage"] })]).length, 1);
  assert.equal(parse([base({ dimensions: ["plan"], project: "storefront" })]).length, 1);
});

test("maxDistinct defaults to 50, accepts 1 to 200 integers and rejects the rest", () => {
  assert.equal(parse([base()])[0].maxDistinct, 50);
  assert.equal(parse([base({ maxDistinct: 1 })])[0].maxDistinct, 1);
  assert.equal(parse([base({ maxDistinct: 200 })])[0].maxDistinct, 200);
  for (const value of [0, 201, -1, 2.5, "10", null]) {
    assert.throws(() => parse([base({ maxDistinct: value })]), /metrics\.0\.maxDistinct/);
  }
});

test("valueExpr must be a $field.path string, a number or an object expression", () => {
  assert.equal(parse([base({ valueExpr: "$total" })])[0].valueExpr, "$total");
  assert.equal(parse([base({ valueExpr: "$order.total" })])[0].valueExpr, "$order.total");
  assert.deepEqual(parse([base({ valueExpr: { $multiply: ["$a", 2] } })])[0].valueExpr, { $multiply: ["$a", 2] });
  for (const value of ["total", "", "$", "$$ROOT", "$a b", "$total$", " $total"]) {
    assert.throws(() => parse([base({ valueExpr: value })]), /metrics\.0\.valueExpr: must be a "\$field\.path" string/);
  }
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

test("the identifier rule refuses segments ending in id or ids and accepts the others", () => {
  for (const field of ["paid", "valid", "orderId", "orderIDs", "kids"]) {
    assert.throws(() => parse([base({ dimensions: [field] })]), /not allowed as a dimension/);
  }
  for (const field of ["identifier", "idle", "idiom", "ship", "shipping", "recipient", "ipsum"]) {
    assert.deepEqual(parse([base({ dimensions: [field] })])[0].dimensions, [field]);
  }
});

test("minGroupSize defaults to 5, accepts 1 to 1000 integers and rejects the rest", () => {
  assert.equal(parse([base()])[0].minGroupSize, 5);
  assert.equal(parse([base({ minGroupSize: 1 })])[0].minGroupSize, 1);
  assert.equal(parse([base({ minGroupSize: 1000 })])[0].minGroupSize, 1000);
  for (const value of [0, 1001, -1, 2.5, "5", null]) {
    assert.throws(() => parse([base({ minGroupSize: value })]), /metrics\.0\.minGroupSize/);
  }
});

test("valueExpr field paths go through the same denylist", () => {
  const refused = [
    "$password",
    "$cpf",
    "$customer.email",
    "$userId",
    { $abs: "$senha" },
    { $add: [1, { $multiply: ["$qty", { $cond: [{ $gt: ["$token", 0] }, 1, 0] }] }] },
    { $add: ["$a", "$owner.address.city"] },
  ];
  for (const valueExpr of refused) {
    assert.throws(() => parse([base({ valueExpr })]), (error) => {
      assert.match(error.message, /metrics\.0\.valueExpr: field "[^"]+" is not allowed in metric "orders"/);
      assert.match(error.message, /looks like an (identifier|identifier or personal data) field/);
      return true;
    });
  }
  assert.throws(() => parse([base({ valueExpr: "$password" })]), /field "password"/);
  assert.throws(() => parse([base({ valueExpr: { $abs: "$senha" } })]), /field "senha"/);
  const accepted = ["$total", "$order.total", { $multiply: ["$qty", "$price"] }, { $add: ["$a", 2, "text"] }];
  for (const valueExpr of accepted) {
    assert.deepEqual(parse([base({ valueExpr })])[0].valueExpr, valueExpr);
  }
});

test("match field names and expression paths go through the same denylist", () => {
  const refused = [
    { userId: 1 },
    { "customer.email": { $exists: true } },
    { $and: [{ status: "paid" }, { password: { $ne: null } }] },
    { $or: [{ a: 1 }, { cpf: "1" }] },
    { items: { $not: { $eq: 1 } }, token: "x" },
    { $expr: { $eq: ["$senha", "x"] } },
    { $expr: { $cond: { if: { $gt: ["$user.age", 1] }, then: true, else: false } } },
    { _id: { $gt: 1 } },
  ];
  for (const match of refused) {
    assert.throws(() => parse([base({ match })]), (error) => {
      assert.match(error.message, /metrics\.0\.match: field "[^"]+" is not allowed in metric "orders"/);
      return true;
    });
  }
  const accepted = [
    { status: "paid" },
    { $and: [{ status: "paid" }, { qty: { $gt: 1 } }] },
    { $or: [{ plan: "a" }, { "buyer.country": { $in: ["BR", "US"] } }] },
    { $expr: { $cond: { if: { $gt: ["$qty", 1] }, then: true, else: false } } },
    { note: "$password" },
  ];
  for (const match of accepted) {
    assert.deepEqual(parse([base({ match })])[0].match, match);
  }
});

test("allowDimensions lets a denylisted dimension through but nothing else", () => {
  assert.throws(() => parse([base({ dimensions: ["planName"] })]), /"planName" is not allowed as a dimension/);
  const [metric] = parse([base({ dimensions: ["planName", "country"], allowDimensions: ["planName"] })]);
  assert.deepEqual(metric.dimensions, ["planName", "country"]);
  assert.deepEqual(metric.allowDimensions, ["planName"]);
  assert.equal(parse([base()])[0].allowDimensions.length, 0);
  assert.throws(
    () => parse([base({ dimensions: ["planName", "userId"], allowDimensions: ["planName"] })]),
    /"userId" is not allowed as a dimension/
  );
  assert.throws(
    () => parse([base({ dimensions: ["plan"], allowDimensions: ["planName"] })]),
    /metrics\.0\.allowDimensions: field "planName" is not a dimension of metric "orders"/
  );
  assert.throws(
    () => parse([base({ dimensions: ["project"], allowDimensions: ["project"] })]),
    /"project" is a reserved dimension name/
  );
  assert.throws(
    () => parse([base({ dimensions: ["planName"], allowDimensions: ["planName"], valueExpr: "$password" })]),
    /metrics\.0\.valueExpr: field "password"/
  );
  assert.throws(
    () => parse([base({ dimensions: ["planName"], allowDimensions: ["planName"], match: { userId: 1 } })]),
    /metrics\.0\.match: field "userId"/
  );
  assert.throws(() => parse([base({ allowDimensions: ["a b"] })]), /metrics\.0\.allowDimensions\.0/);
  assert.throws(
    () => parse([base({ allowDimensions: ["a", "b", "c", "d", "e", "f"] })]),
    /metrics\.0\.allowDimensions/
  );
});

test("overriddenDimensions lists only the allowed fields that the denylist would have refused", () => {
  const [metric] = parse([
    base({ dimensions: ["planName", "country", "paid"], allowDimensions: ["planName", "country", "paid"] }),
  ]);
  assert.deepEqual(overriddenDimensions(metric), ["planName", "paid"]);
  assert.deepEqual(overriddenDimensions(parse([base()])[0]), []);
});
