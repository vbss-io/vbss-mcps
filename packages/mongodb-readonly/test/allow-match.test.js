import test from "node:test";
import assert from "node:assert/strict";
import {
  parseMetricsDefinition,
  buildMetricPipeline,
  buildDistinctPipeline,
  buildLatestPipeline,
  buildNonDatePipeline,
  guardMetric,
  matchFieldProblem,
  overriddenMatch,
} from "../src/metrics.js";
import { parseAllowlist } from "../src/allowlist.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { makeManager, org } from "./helpers.js";

const ENV = "MONGO_DEMO_METRICS_FILE";
const NOW = new Date("2026-11-18T12:00:00Z");
const RANGE = { from: "2026-09-01", to: "2026-10-31" };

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

function tenant(overrides = {}) {
  return base({ match: { appId: "app-1" }, allowMatch: ["appId"], ...overrides });
}

function parse(metrics) {
  return parseMetricsDefinition(JSON.stringify({ metrics }), ENV);
}

const LITERALS = /values must be literal strings, numbers or booleans/;
const SHAPE = /only a literal, \$eq or \$in of literals/;
const LIST = /\$in takes an array of 1 to 20 literals/;
const STRING = /string values must match/;

test("allowMatch lets a tenant field filter the match through the denylist", () => {
  const [metric] = parse([tenant({ match: { appId: "app-1", status: "paid" } })]);
  assert.deepEqual(metric.allowMatch, ["appId"]);
  assert.deepEqual(metric.match, { appId: "app-1", status: "paid" });
  const accepted = [
    { appId: "app-1" },
    { appId: 42 },
    { appId: true },
    { appId: { $eq: "app-1" } },
    { appId: { $in: ["app-1", "app-2", 3, false] } },
    { appId: { $in: Array.from({ length: 20 }, (_, index) => `app-${index}`) } },
    { appId: "A".repeat(64) },
    { appId: "9.a_b-c" },
  ];
  for (const match of accepted) assert.equal(parse([tenant({ match })]).length, 1, JSON.stringify(match));
  assert.equal(parse([tenant({ allowMatch: ["tenantId"], match: { tenantId: "t1" } })]).length, 1);
  assert.equal(parse([tenant({ allowMatch: ["meta.orgId"], match: { "meta.orgId": "o1" } })]).length, 1);
  for (const field of ["workspaceId", "projectId", "siteId", "storeId", "restaurantId", "orgId", "tenantId", "appId"]) {
    assert.equal(parse([tenant({ allowMatch: [field], match: { [field]: "x1" } })]).length, 1, field);
    assert.equal(matchFieldProblem(field), null, field);
  }
  assert.equal(parse([tenant({ allowMatch: ["tenant"], match: { tenant: "t1" } })]).length, 1);
});

test("without allowMatch the denylist still refuses a tenant field in match", () => {
  assert.throws(() => parse([base({ match: { appId: "app-1" } })]), /field "appId" is not allowed in metric "orders"/);
  assert.throws(() => parse([base({ match: { tenantId: { $in: ["a"] } } })]), /"tenantId" looks like an identifier field/);
});

test("allowMatch rejects values that are not a plain equality or $in of literals", () => {
  const refused = [
    [{ appId: { $ne: "a" } }, SHAPE],
    [{ appId: { $nin: ["a"] } }, SHAPE],
    [{ appId: { $exists: true } }, SHAPE],
    [{ appId: { $gte: "a" } }, SHAPE],
    [{ appId: { $gt: 1, $lt: 5 } }, SHAPE],
    [{ appId: { $in: ["a"], $ne: "b" } }, SHAPE],
    [{ appId: { $not: { $eq: "a" } } }, SHAPE],
    [{ appId: { $regex: "a" } }, SHAPE],
    [{ appId: {} }, SHAPE],
    [{ appId: { $in: [] } }, LIST],
    [{ appId: { $in: "a" } }, LIST],
    [{ appId: { $in: Array.from({ length: 21 }, (_, index) => `app-${index}`) } }, LIST],
    [{ appId: { $in: ["a", null] } }, LITERALS],
    [{ appId: { $in: ["a", ["b"]] } }, LITERALS],
    [{ appId: { $in: [{ x: 1 }] } }, LITERALS],
    [{ appId: null }, LITERALS],
    [{ appId: ["a"] }, LITERALS],
    [{ appId: { $eq: null } }, LITERALS],
    [{ appId: { $eq: { $gt: 1 } } }, LITERALS],
    [{ appId: "" }, STRING],
    [{ appId: "-app" }, STRING],
    [{ appId: ".app" }, STRING],
    [{ appId: "a b" }, STRING],
    [{ appId: "a@b" }, STRING],
    [{ appId: "$app" }, STRING],
    [{ appId: "$$ROOT" }, STRING],
    [{ appId: "a".repeat(65) }, STRING],
    [{ appId: { $in: ["ok", "bad value"] } }, STRING],
  ];
  for (const [match, pattern] of refused) {
    assert.throws(
      () => parse([tenant({ match })]),
      (error) => {
        assert.match(error.message, /metrics\.0\.allowMatch: field "appId" in the match of metric "orders"/);
        assert.match(error.message, pattern);
        return true;
      },
      JSON.stringify(match)
    );
  }
  const infinite = JSON.stringify({ metrics: [tenant({ match: { appId: 0 } })] }).replace('"appId":0', '"appId":1e999');
  assert.throws(() => parseMetricsDefinition(infinite, ENV), LITERALS);
});

test("allowMatch field must be a top-level condition of match", () => {
  const missing = /metrics\.0\.allowMatch: field "appId" must appear in the match of metric "orders" as a top-level condition/;
  assert.throws(() => parse([base({ allowMatch: ["appId"] })]), missing);
  assert.throws(() => parse([base({ allowMatch: ["appId"], match: { status: "paid" } })]), missing);
  assert.throws(() => parse([tenant({ match: { $and: [{ appId: "app-1" }] } })]), missing);
  assert.throws(() => parse([tenant({ match: { $or: [{ appId: "app-1" }, { status: "paid" }] } })]), missing);
  assert.throws(() => parse([tenant({ match: { $expr: { $eq: ["$appId", "app-1"] } } })]), missing);
  assert.throws(() => parse([tenant({ match: { "meta.appId": "app-1" } })]), missing);
});

test("allowMatch does not lift the denylist anywhere else", () => {
  const refusedMatch = /metrics\.0\.match: field "appId" is not allowed in metric "orders"/;
  assert.throws(() => parse([tenant({ match: { appId: "app-1", $and: [{ appId: "app-1" }] } })]), refusedMatch);
  assert.throws(
    () => parse([tenant({ match: { appId: "app-1", $expr: { $eq: ["$appId", "app-1"] } } })]),
    refusedMatch
  );
  assert.throws(
    () => parse([tenant({ valueExpr: "$appId" })]),
    /metrics\.0\.valueExpr: field "appId" is not allowed in metric "orders"/
  );
  assert.throws(
    () => parse([tenant({ valueExpr: { $abs: "$appId" } })]),
    /metrics\.0\.valueExpr: field "appId" is not allowed/
  );
  assert.throws(() => parse([tenant({ dateField: "appId" })]), /metrics\.0\.dateField: field "appId" is not allowed/);
  assert.throws(
    () => parse([tenant({ match: { appId: "app-1", userId: 3 } })]),
    /metrics\.0\.match: field "userId" is not allowed in metric "orders"/
  );
  assert.throws(
    () => parse([tenant({ dimensions: ["appId"] })]),
    /metrics\.0\.dimensions: field "appId" is not allowed as a dimension in metric "orders"/
  );
  assert.throws(
    () => parse([tenant({ dimensions: ["appId"], allowDimensions: ["appId"] })]),
    /metrics\.0\.allowMatch: field "appId" cannot be both a dimension and an allowMatch field in metric "orders"/
  );
  assert.throws(
    () => parse([tenant({ dimensions: ["otherId"] })]),
    /metrics\.0\.dimensions: field "otherId" is not allowed as a dimension/
  );
});

test("allowMatch refuses personal data fields even when listed", () => {
  const never = [
    "userId",
    "user.id",
    "emailId",
    "email",
    "name",
    "tenantName",
    "nomeId",
    "loginId",
    "phoneId",
    "cpf",
    "cnpjId",
    "documentId",
    "addressId",
    "birthId",
    "passwordId",
    "tokenId",
    "accessToken",
    "Customer.UserId",
    "_id",
    "id",
    "uid",
    "meta.id",
    "customerId",
    "clientId",
    "clienteId",
    "pessoaId",
    "personId",
    "accountId",
    "sessionId",
    "deviceId",
    "ownerId",
    "owner.orgId",
    "usuarioId",
    "memberId",
    "teamMemberIds",
  ];
  for (const field of never) {
    assert.throws(
      () => parse([tenant({ allowMatch: [field], match: { [field]: "x1" } })]),
      /metrics\.0\.allowMatch: field ".+" is not allowed in allowMatch of metric "orders": ".+" looks like personal data and can never be allowed in allowMatch/,
      field
    );
  }
});

test("allowMatch lifts only the identifier rule, not the other denylist rules", () => {
  const other = ["ipId", "cepId", "rgid", "pixId", "ssnId", "dobId", "ipv4", "secretId", "saltId", "hashId", "senhaId", "mailId", "celularId", "enderecoId", "nascimentoId", "chavepixId", "remoteaddrId", "telefoneId", "documentoId", "passwdId"];
  for (const field of other) {
    assert.throws(
      () => parse([tenant({ allowMatch: [field], match: { [field]: "x1" } })]),
      /metrics\.0\.allowMatch: field ".+" is not allowed in allowMatch of metric "orders": ".+" (is not a plain identifier field; allowMatch only lifts the rule for names ending in id or ids|looks like personal data)/,
      field
    );
  }
  assert.equal(matchFieldProblem("appId"), null);
  assert.equal(matchFieldProblem("tenantIds"), null);
  assert.match(matchFieldProblem("uid"), /can never be allowed in allowMatch/);
  assert.equal(matchFieldProblem("tenant"), null);
  assert.match(matchFieldProblem("secretId"), /not a plain identifier field/);
  assert.match(matchFieldProblem("userId"), /can never be allowed in allowMatch/);
});

test("allowMatch allows at most one field and validates its shape", () => {
  assert.throws(
    () => parse([tenant({ allowMatch: ["appId", "tenantId"], match: { appId: "a", tenantId: "t" } })]),
    /metrics\.0\.allowMatch: Array must contain at most 1 element/
  );
  assert.throws(() => parse([tenant({ allowMatch: ["$appId"] })]), /metrics\.0\.allowMatch\.0: must be a plain field path/);
  assert.throws(() => parse([tenant({ allowMatch: "appId" })]), /metrics\.0\.allowMatch/);
});

test("overriddenMatch lists every allowMatch field, also when the denylist would accept it", () => {
  assert.deepEqual(overriddenMatch(parse([tenant()])[0]), ["appId"]);
  assert.deepEqual(overriddenMatch(parse([tenant({ allowMatch: ["tenant"], match: { tenant: "t1" } })])[0]), ["tenant"]);
  assert.deepEqual(overriddenMatch(parse([base()])[0]), []);
});

test("allowMatch metrics on the same collection may differ in the tenant value and in project only", () => {
  const first = tenant({ name: "revenue", unit: "BRL", valueExpr: "$total", project: "alpha", match: { appId: "a", status: "paid" } });
  const second = tenant({ name: "revenue", unit: "BRL", valueExpr: "$total", project: "beta", match: { appId: "b", status: "paid" } });
  const third = tenant({ name: "orders", project: "gamma", match: { status: "paid", appId: { $in: ["c", "d"] } } });
  assert.equal(parse([first, second, third]).length, 3);
  assert.equal(parse([first, { ...second, match: { appId: "a", status: "paid" } }]).length, 2);
  assert.equal(
    parse([first, tenant({ name: "same", project: "alpha", match: { appId: { $in: ["a"] }, status: "paid" } })]).length,
    2
  );
  assert.equal(
    parse([
      tenant({ name: "x", match: { appId: { $in: ["a", "b"] } } }),
      tenant({ name: "y", match: { appId: { $in: ["b", "a"] } } }),
    ]).length,
    2
  );
});

test("allowMatch shared-collection relaxation keeps every other difference refused", () => {
  const first = tenant({ name: "first", project: "alpha", match: { appId: "a", status: "paid" } });
  const refused = [
    [{ match: { appId: "b", status: "refunded" } }, "match"],
    [{ match: { appId: "b" } }, "match"],
    [{ match: { appId: "b", status: "paid", extra: 1 } }, "match"],
    [{ dimensions: ["plan"] }, "dimensions"],
    [{ minGroupSize: 10 }, "minGroupSize"],
    [{ granularity: "day" }, "granularity"],
    [{ dateField: "paymentDate" }, "dateField"],
    [{ maxDistinct: 10 }, "maxDistinct"],
    [{ allowDimensions: ["planName"], dimensions: ["planName"] }, "dimensions"],
  ];
  for (const [overrides, field] of refused) {
    const second = tenant({ name: "second", project: "beta", match: { appId: "b", status: "paid" }, ...overrides });
    assert.throws(
      () => parse([first, second]),
      (error) => {
        assert.match(error.message, /metrics\.1\.collection: metrics "first@alpha" and "second@beta" both use collection "shop\.orders"/);
        assert.ok(error.message.includes(`but differ in ${field};`), error.message);
        assert.match(error.message, /may differ only in name, unit and valueExpr/);
        return true;
      },
      field
    );
  }
  assert.throws(
    () => parse([first, tenant({ allowMatch: ["tenantId"], match: { tenantId: "b", status: "paid" }, name: "other" })]),
    /but differ in (match|allowMatch);/
  );
  assert.throws(() => parse([first, base({ name: "plain", match: { status: "paid" } })]), /but differ in (match|allowMatch);/);
  assert.throws(
    () => parse([first, base({ name: "plain", match: { appId: "b", status: "paid" } })]),
    /metrics\.1\.match: field "appId" is not allowed/
  );
  assert.throws(
    () => parse([base({ name: "a", match: { status: "paid" } }), base({ name: "b", match: { status: "paid" }, project: "other" })]),
    /but differ in project;/
  );
});

test("allowMatch metrics on the same collection must have disjoint or identical tenant values", () => {
  const overlaps = [
    [{ appId: { $in: ["a", "b"] } }, { appId: { $in: ["b", "c"] } }],
    [{ appId: { $in: ["a", "b"] } }, { appId: "b" }],
    [{ appId: "a" }, { appId: { $in: ["a", "b"] } }],
    [{ appId: { $in: ["a", "b"] } }, { appId: { $eq: "a" } }],
  ];
  for (const [left, right] of overlaps) {
    assert.throws(
      () => parse([tenant({ name: "left", match: left }), tenant({ name: "right", match: right })]),
      /metrics\.1\.collection: metrics "left" and "right" both use collection "shop\.orders" but share some allowMatch values of "appId"; the values of metrics on the same collection must be disjoint or identical/,
      JSON.stringify([left, right])
    );
  }
  assert.throws(
    () =>
      parse([
        tenant({ name: "a", match: { appId: "a" } }),
        tenant({ name: "b", match: { appId: "b" } }),
        tenant({ name: "c", match: { appId: { $in: ["b", "c"] } } }),
      ]),
    /metrics\.2\.collection: metrics "b" and "c" both use collection/
  );
  assert.equal(parse([tenant({ name: "n", match: { appId: 1 } }), tenant({ name: "s", match: { appId: "1" } })]).length, 2);
});

test("allowMatch keeps the tenant filter in every pipeline and passes the allowlist guard", () => {
  const [metric] = parse([tenant({ match: { appId: { $in: ["a", "b"] }, status: "paid" } })]);
  const range = { fromDay: "2026-10-01", toDay: "2026-10-31" };
  const filter = { appId: { $in: ["a", "b"] }, status: "paid" };
  const pipeline = buildMetricPipeline(metric, range, "UTC", 10);
  assert.deepEqual(pipeline[0].$match.$and[1], filter);
  assert.deepEqual(buildDistinctPipeline(metric, range, "UTC")[0].$match.$and[1], filter);
  assert.deepEqual(buildNonDatePipeline(metric, range)[0].$match.$and[1], filter);
  guardMetric({ allowlist: parseAllowlist("shop", ENV) }, metric, pipeline);
});

function result(rows) {
  return (pipeline) => {
    if (pipeline.some((stage) => stage.$count === "nonDate")) return [];
    if (pipeline.some((stage) => "$count" in stage)) return [{ distinct: 1 }];
    if (pipeline.some((stage) => "$group" in stage)) return rows;
    return [{ value: new Date("2026-11-17T10:00:00.000Z") }];
  };
}

test("source_health lists the match fields overridden by allowMatch", async () => {
  const metrics = parse([tenant({ project: "alpha" }), tenant({ name: "plain", collection: "plain", match: { appId: "x" } })]);
  const { manager } = makeManager([org("demo", "shop", { metrics })], { aggregateResult: result([]) });
  const health = await collectSourceHealth(manager, NOW);
  assert.equal(health.details["demo.orders@alpha.overriddenMatch"], "appId");
  assert.equal(health.details["demo.plain.overriddenMatch"], "appId");
  assert.equal(health.ok, true);

  const lifted = parse([tenant({ allowMatch: ["tenant"], match: { tenant: "t1" } })]);
  const none = makeManager([org("demo", "shop", { metrics: lifted })], { aggregateResult: result([]) });
  const noneHealth = await collectSourceHealth(none.manager, NOW);
  assert.equal(noneHealth.details["demo.orders.overriddenMatch"], "tenant");

  const plain = makeManager([org("demo", "shop", { metrics: parse([base()]) })], { aggregateResult: result([]) });
  const plainHealth = await collectSourceHealth(plain.manager, NOW);
  assert.equal("demo.orders.overriddenMatch" in plainHealth.details, false);

  const down = makeManager([org("demo", "shop", { metrics })], { aggregateResult: result([]), pingError: "connect ECONNREFUSED" });
  const downHealth = await collectSourceHealth(down.manager, NOW);
  assert.equal(downHealth.details["demo.orders@alpha.overriddenMatch"], "appId");
  assert.equal(downHealth.details["demo.orders@alpha.ok"], false);
});

test("buildLatestPipeline carries the metric match, including the tenant filter", () => {
  const [metric] = parse([tenant({ match: { appId: { $in: ["a", "b"] }, status: "paid" } })]);
  const pipeline = buildLatestPipeline(metric, { fromDay: "2026-08-20", toDay: "2026-11-19" }, "UTC");
  assert.deepEqual(pipeline[0].$match.$and[1], { appId: { $in: ["a", "b"] }, status: "paid" });
  assert.equal(pipeline[0].$match.$and[0].createdAt.$type, "date");
  assert.deepEqual(pipeline.slice(1), [
    { $sort: { createdAt: -1 } },
    { $limit: 1 },
    { $project: { _id: 0, value: "$createdAt" } },
  ]);
  guardMetric({ allowlist: parseAllowlist("shop", ENV) }, metric, pipeline);
});

test("allowMatch tenant values are compared case-insensitively across metrics on one collection", () => {
  const overlaps = [
    [{ appId: { $in: ["a", "B"] } }, { appId: "b" }],
    [{ appId: "b" }, { appId: { $in: ["a", "B"] } }],
    [{ appId: "App-1" }, { appId: "app-1" }],
    [{ appId: { $in: ["a", "A"] } }, { appId: "a" }],
    [{ appId: { $in: ["x", "Y"] } }, { appId: { $in: ["y", "z"] } }],
  ];
  for (const [left, right] of overlaps) {
    assert.throws(
      () => parse([tenant({ name: "left", match: left }), tenant({ name: "right", match: right })]),
      /share some allowMatch values of "appId"/,
      JSON.stringify([left, right])
    );
  }
  const disjoint = [tenant({ name: "left", match: { appId: { $in: ["a", "B"] } } }), tenant({ name: "right", match: { appId: { $in: ["c", "D"] } } })];
  assert.equal(parse(disjoint).length, 2);
  const identical = [tenant({ name: "left", match: { appId: { $in: ["a", "B"] } } }), tenant({ name: "right", match: { appId: { $in: ["B", "a"] } } })];
  assert.equal(parse(identical).length, 2);
});

test("source_health sends the tenant filter in its bounded queries", async () => {
  const metrics = parse([tenant({ dimensions: ["plan"], match: { appId: "app-1" } })]);
  const { manager, pipelines } = makeManager([org("demo", "shop", { metrics })], { aggregateResult: result([]) });
  await collectSourceHealth(manager, NOW);
  const matches = pipelines.map((pipeline) => JSON.stringify(pipeline[0].$match));
  assert.equal(matches.length, 3);
  assert.equal(matches.every((text) => text.includes('"appId":"app-1"')), true);
  assert.equal(pipelines.some((pipeline) => pipeline.some((stage) => "$sort" in stage)), true);
});

test("an allowMatch metric still applies minGroupSize, maxDistinct and the current-month withholding", async () => {
  const metrics = parse([tenant({ dimensions: ["plan"], maxDistinct: 2, project: "alpha" })]);
  const rows = [
    { _id: { period: "2026-10", d0: "pro" }, value: 5, count: 5 },
    { _id: { period: "2026-10", d0: "rare" }, value: 1, count: 1 },
  ];
  const { manager, pipelines } = makeManager([org("demo", "shop", { metrics })], { aggregateResult: result(rows) });
  const snapshot = await collectSourceSnapshot(manager, RANGE, { now: NOW });
  assert.deepEqual(snapshot.series.map((series) => series.dimensions), [{ plan: "pro", project: "alpha" }]);
  assert.equal(JSON.stringify(snapshot).includes("rare"), false);
  assert.equal(JSON.stringify(pipelines[0][0].$match).includes('"appId":"app-1"'), true);

  const many = makeManager([org("demo", "shop", { metrics })], {
    aggregateResult: result([...rows, { _id: { period: "2026-10", d0: "ent" }, value: 5, count: 5 }]),
  });
  const granular = await collectSourceSnapshot(many.manager, RANGE, { now: NOW });
  assert.deepEqual(granular.series[0].dimensions, { plan: "*", project: "alpha" });
  assert.match(granular.notes[0], /dimension too granular/);

  const open = makeManager([org("demo", "shop", { metrics })], { aggregateResult: result(rows) });
  const current = await collectSourceSnapshot(open.manager, { from: "2026-11-01", to: "2026-11-30" }, { now: NOW });
  assert.equal(open.pipelines.length, 0);
  assert.equal(current.series[0].points[0].value, null);
  assert.equal(current.series[0].points[0].completeness, "partial");
  assert.match(current.notes[0], /current month withheld until it closes/);
});

test("two tenants on one collection publish separate series by project", async () => {
  const metrics = parse([
    tenant({ project: "alpha", match: { appId: "a" } }),
    tenant({ project: "beta", match: { appId: "b" } }),
  ]);
  const rows = [{ _id: { period: "2026-10" }, value: 7, count: 7 }];
  const { manager, pipelines } = makeManager([org("demo", "shop", { metrics })], { aggregateResult: result(rows) });
  const snapshot = await collectSourceSnapshot(manager, RANGE, { now: NOW });
  assert.deepEqual(snapshot.series.map((series) => series.dimensions.project), ["alpha", "beta"]);
  assert.equal(pipelines.length, 2);
  assert.equal(JSON.stringify(pipelines[0][0].$match).includes('"appId":"a"'), true);
  assert.equal(JSON.stringify(pipelines[1][0].$match).includes('"appId":"b"'), true);
});
