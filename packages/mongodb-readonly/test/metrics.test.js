import test from "node:test";
import assert from "node:assert/strict";
import {
  parseMetricsDefinition,
  loadMetricsFile,
  assertUniqueAcrossOrganizations,
  buildMetricPipeline,
  buildLatestPipeline,
  buildDistinctPipeline,
  buildNonDatePipeline,
  buildRangeCondition,
  NON_DATE_LIMIT,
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
    allowMatch: [],
    emptyAsZero: false,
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
        createdAt: { $type: "date", $gte: new Date("2026-09-01T00:00:00Z"), $lt: new Date("2026-11-19T00:00:00Z") },
      },
    },
    {
      $group: {
        _id: {
          period: {
            $dateToString: {
              format: "%Y-%m",
              date: "$createdAt",
              timezone: "UTC",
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
  assert.deepEqual(pipeline[0].$match.$and[0].createdAt, {
    $type: "date",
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

test("buildRangeCondition matches only BSON dates between the zone's local midnights", () => {
  assert.deepEqual(buildRangeCondition("createdAt", { fromDay: "2026-11-01", toDay: "2026-11-02" }, "America/Sao_Paulo"), {
    createdAt: { $type: "date", $gte: new Date("2026-11-01T03:00:00Z"), $lt: new Date("2026-11-03T03:00:00Z") },
  });
  assert.deepEqual(buildRangeCondition("createdAt", { fromDay: "2026-12-30", toDay: "2026-12-31" }, "UTC"), {
    createdAt: { $type: "date", $gte: new Date("2026-12-30T00:00:00Z"), $lt: new Date("2027-01-01T00:00:00Z") },
  });
});

test("buildNonDatePipeline counts string dates in the window with the metric match and a cap", () => {
  const [metric] = parse([base({ match: { status: "paid" } })]);
  assert.deepEqual(buildNonDatePipeline(metric, { fromDay: "2026-08-20", toDay: "2026-11-19" }), [
    { $match: { $and: [{ createdAt: { $type: "string", $gte: "2026-08-20", $lt: "2026-11-20" } }, { status: "paid" }] } },
    { $limit: NON_DATE_LIMIT + 1 },
    { $count: "nonDate" },
  ]);
  const [plain] = parse([base()]);
  assert.deepEqual(buildNonDatePipeline(plain, { fromDay: "2026-12-01", toDay: "2026-12-31" })[0], {
    $match: { createdAt: { $type: "string", $gte: "2026-12-01", $lt: "2027-01-01" } },
  });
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
  assert.deepEqual(pipeline[0].$match.createdAt.$type, "date");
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
  for (const field of ["identifier", "idle", "idiom", "shipping", "recipient"]) {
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

test("schema errors keep the original wording for every issue kind", () => {
  const messageOf = (definition) => {
    try {
      parseMetricsDefinition(JSON.stringify(definition), ENV);
    } catch (error) {
      return error.message.replace(`Invalid metrics definition in ${ENV}: `, "");
    }
    return null;
  };
  const without = (key) => {
    const metric = base();
    delete metric[key];
    return metric;
  };
  assert.equal(messageOf([]), "(root): Expected object, received array");
  assert.equal(messageOf({}), "metrics: Required");
  assert.equal(messageOf({ metrics: [] }), "metrics: Array must contain at least 1 element(s)");
  assert.equal(messageOf({ metrics: [base()], other: 1 }), "(root): Unrecognized key(s) in object: 'other'");
  assert.equal(messageOf({ metrics: [base({ foo: 1, bar: 2 })] }), "metrics.0: Unrecognized key(s) in object: 'foo', 'bar'");
  assert.equal(messageOf({ metrics: [without("name")] }), "metrics.0.name: Required");
  assert.equal(messageOf({ metrics: [base({ collection: null })] }), "metrics.0.collection: Expected string, received null");
  assert.equal(messageOf({ metrics: [base({ name: "   " })] }), "metrics.0.name: String must contain at least 1 character(s)");
  assert.equal(messageOf({ metrics: [base({ unit: "a".repeat(41) })] }), "metrics.0.unit: String must contain at most 40 character(s)");
  assert.equal(messageOf({ metrics: [base({ dimensions: ["a", "b", "c", "d", "e", "f"] })] }), "metrics.0.dimensions: Array must contain at most 5 element(s)");
  assert.equal(messageOf({ metrics: [base({ maxDistinct: 0 })] }), "metrics.0.maxDistinct: Number must be greater than or equal to 1");
  assert.equal(messageOf({ metrics: [base({ maxDistinct: 201 })] }), "metrics.0.maxDistinct: Number must be less than or equal to 200");
  assert.equal(messageOf({ metrics: [base({ maxDistinct: 1.5 })] }), "metrics.0.maxDistinct: Expected integer, received float");
  assert.equal(messageOf({ metrics: [base({ maxDistinct: "5" })] }), "metrics.0.maxDistinct: Expected number, received string");
  assert.equal(messageOf({ metrics: [base({ match: [] })] }), "metrics.0.match: Expected object, received array");
  assert.equal(messageOf({ metrics: [base({ granularity: "week" })] }), "metrics.0.granularity: Invalid enum value. Expected 'month' | 'day', received 'week'");
  assert.equal(messageOf({ metrics: [without("granularity")] }), "metrics.0.granularity: Required");
  assert.equal(messageOf({ metrics: [base({ valueExpr: true })] }), "metrics.0.valueExpr: Invalid input");
});
