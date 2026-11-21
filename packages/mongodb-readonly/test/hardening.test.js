import test from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { parseMetricsDefinition } from "../src/metrics.js";
import { todayIn } from "../src/period.js";
import { makeManager, org } from "./helpers.js";

const ENV = "MONGO_DEMO_METRICS_FILE";
const CLOSED = new Date("2026-11-18T12:00:00Z");
const OPEN = new Date("2026-10-20T12:00:00Z");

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

function payment(day, plan, amount) {
  return { createdAt: new Date(`${day}T10:00:00Z`), plan, amount };
}

const PAYMENTS = [
  payment("2026-09-04", "pro", 100),
  payment("2026-09-08", "pro", 100),
  payment("2026-09-12", "pro", 100),
  payment("2026-09-16", "pro", 100),
  payment("2026-09-20", "pro", 100),
  ...[2, 4, 6, 8, 10, 13].map((day) => payment(`2026-10-${String(day).padStart(2, "0")}`, "pro", 100)),
  ...[3, 5, 7, 9, 12].map((day) => payment(`2026-10-${String(day).padStart(2, "0")}`, "enterprise", 1000)),
  payment("2026-10-16", "enterprise", 4999),
  ...[1, 1, 1, 1, 1].map(() => payment("2026-10-14", "pro", 10)),
];

function comparable(value, argument) {
  if (argument instanceof Date) return value instanceof Date;
  return typeof value === typeof argument && !(value instanceof Date);
}

function conditionHolds(value, operator, argument) {
  if (operator === "$type") return argument === "date" ? value instanceof Date : typeof value === argument;
  if (!comparable(value, argument)) return false;
  if (operator === "$gte") return value >= argument;
  if (operator === "$lt") return value < argument;
  throw new Error(`simulator does not support ${operator}`);
}

function matches(doc, query) {
  return Object.entries(query).every(([key, condition]) => {
    if (key === "$and") return condition.every((item) => matches(doc, item));
    if (key === "$or") return condition.some((item) => matches(doc, item));
    const value = doc[key];
    if (typeof condition !== "object" || condition === null || condition instanceof Date) return value === condition;
    return Object.entries(condition).every(([operator, argument]) => conditionHolds(value, operator, argument));
  });
}

function periodOf(doc, spec) {
  const input = typeof spec.date === "string" ? spec.date : spec.date.$convert.input;
  const raw = doc[input.slice(1)];
  const at = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(at.getTime())) return null;
  const local = todayIn(at, spec.timezone);
  return spec.format === "%Y-%m" ? local.slice(0, 7) : local;
}

function simulate(docs) {
  return (pipeline) => {
    const selected = docs.filter((doc) => matches(doc, pipeline[0].$match));
    const counter = pipeline.find((stage) => "$count" in stage)?.$count;
    const group = pipeline.find((stage) => "$group" in stage)?.$group;
    if (counter && !group) return selected.length === 0 ? [] : [{ [counter]: selected.length }];
    if (!group) {
      const project = pipeline.find((stage) => "$project" in stage).$project;
      const field = project.value.slice(1);
      const latest = [...selected].sort((a, b) => b[field] - a[field])[0];
      return latest ? [{ value: latest[field] }] : [];
    }
    const dimensionKeys = Object.keys(group._id).filter((key) => key !== "period");
    const sum = group.value?.$sum;
    const groups = new Map();
    for (const doc of selected) {
      const id = group._id.period ? { period: periodOf(doc, group._id.period.$dateToString) } : {};
      for (const key of dimensionKeys) id[key] = doc[group._id[key].slice(1)];
      const identity = JSON.stringify(id);
      const entry = groups.get(identity) ?? { _id: id, value: 0, count: 0 };
      entry.value += typeof sum === "string" ? doc[sum.slice(1)] : sum;
      entry.count += 1;
      groups.set(identity, entry);
    }
    const rows = [...groups.values()].sort((a, b) => (JSON.stringify(a._id) < JSON.stringify(b._id) ? -1 : 1));
    return counter ? (rows.length === 0 ? [] : [{ [counter]: rows.length }]) : rows;
  };
}

const DIFFERENCING_METRICS = [
  base({ name: "revenue", unit: "BRL", collection: "payments", valueExpr: "$amount", dimensions: ["plan"] }),
  base({ name: "revenue_total", unit: "BRL", collection: "ledger", valueExpr: "$amount" }),
  base({ name: "revenue_daily", unit: "BRL", collection: "daily", valueExpr: "$amount", granularity: "day" }),
];

async function snapshotAt(now, range, docs = PAYMENTS, metrics = DIFFERENCING_METRICS, maxRows = 1000) {
  const { manager, pipelines } = makeManager([org("demo", "shop", { metrics: parse(metrics) })], {
    aggregateResult: simulate(docs),
  });
  const snapshot = await collectSourceSnapshot(manager, range, { now, maxRows });
  return { snapshot, pipelines };
}

function day(number, month = "10") {
  return `2026-${month}-${String(number).padStart(2, "0")}`;
}

function overlappingRanges() {
  const ranges = [];
  for (let from = 1; from <= 31; from += 1) {
    for (let to = from; to <= 31; to += 1) ranges.push({ from: day(from), to: day(to) });
    ranges.push({ from: day(from), to: "2026-11-05" });
  }
  ranges.push({ from: "2026-09-15", to: "2026-10-15" }, { from: "2026-09-15", to: "2026-10-16" });
  return ranges;
}

async function emittedValues(now) {
  const seen = new Map();
  for (const range of overlappingRanges()) {
    const { snapshot } = await snapshotAt(now, range);
    for (const series of snapshot.series) {
      for (const point of series.points) {
        if (point.value === null) continue;
        const key = `${series.metric}|${JSON.stringify(series.dimensions)}|${point.from.slice(0, series.metric === "revenue_daily" ? 10 : 7)}`;
        if (!seen.has(key)) seen.set(key, new Set());
        seen.get(key).add(point.value);
      }
    }
  }
  return seen;
}

test("A: overlapping requests over a closed month never emit two different values for the same point", async () => {
  const seen = await emittedValues(CLOSED);
  const drifting = [...seen.entries()].filter(([, values]) => values.size > 1).map(([key, values]) => `${key}: ${[...values]}`);
  assert.deepEqual(drifting, []);
  assert.deepEqual([...seen.get('revenue|{"plan":"enterprise"}|2026-10')], [9999]);
  assert.deepEqual([...seen.get("revenue_total|{}|2026-10")], [10649]);
});

test("A: the exact repro 10-01..10-15 vs 10-01..10-16 cannot isolate the 4999 payment", async () => {
  for (const now of [OPEN, CLOSED]) {
    const monthlyOnly = DIFFERENCING_METRICS.slice(0, 2);
    const first = (await snapshotAt(now, { from: "2026-10-01", to: "2026-10-15" }, PAYMENTS, monthlyOnly)).snapshot;
    const second = (await snapshotAt(now, { from: "2026-10-01", to: "2026-10-16" }, PAYMENTS, monthlyOnly)).snapshot;
    const monthly = (snapshot) => snapshot.series.map((series) => JSON.stringify([series.dimensions, series.points]));
    assert.deepEqual(monthly(first), monthly(second));
    assert.equal(first.revision, second.revision);
    const values = [first, second].flatMap((snapshot) =>
      snapshot.series.flatMap((series) => series.points.map((point) => point.value))
    );
    for (const a of values) for (const b of values) if (a !== null && b !== null) assert.notEqual(Math.abs(a - b), 4999);
  }
});

test("A: the current month is never emitted for a metric with dimensions or minGroupSize above 1", async () => {
  const seen = await emittedValues(OPEN);
  assert.deepEqual(
    [...seen.keys()].filter((key) => key.endsWith("|2026-10") && !key.startsWith("revenue_daily")),
    []
  );
  const { snapshot, pipelines } = await snapshotAt(OPEN, { from: "2026-10-01", to: "2026-10-16" });
  for (const name of ["revenue", "revenue_total"]) {
    const series = snapshot.series.filter((item) => item.metric === name);
    assert.equal(series.length, 1);
    assert.deepEqual(series[0].points, [{ from: "2026-10-01", to: "2026-10-31", value: null, completeness: "partial" }]);
  }
  assert.ok(snapshot.notes.includes("revenue: current month withheld until it closes"));
  assert.ok(snapshot.notes.includes("revenue_total: current month withheld until it closes"));
  assert.equal(pipelines.length, 1);
});

test("A: a closed month is emitted, the open one withheld, in the same request", async () => {
  const { snapshot, pipelines } = await snapshotAt(OPEN, { from: "2026-09-10", to: "2026-10-05" });
  const total = snapshot.series.find((series) => series.metric === "revenue_total");
  assert.deepEqual(total.points, [
    { from: "2026-09-01", to: "2026-09-30", value: 500, completeness: "complete" },
    { from: "2026-10-01", to: "2026-10-31", value: null, completeness: "partial" },
  ]);
  const monthly = pipelines.find((pipeline) => pipeline[1].$group._id.period.$dateToString.format === "%Y-%m");
  assert.deepEqual(monthly[0].$match.createdAt, {
    $type: "date",
    $gte: new Date("2026-09-01T00:00:00Z"),
    $lt: new Date("2026-10-01T00:00:00Z"),
  });
});

test("A: month windows snap to whole months in the zone and the period reports the snapped range", async () => {
  const { snapshot, pipelines } = await snapshotAt(CLOSED, { from: "2026-10-10", to: "2026-10-20" }, PAYMENTS, [
    DIFFERENCING_METRICS[0],
  ]);
  assert.deepEqual(snapshot.period, { from: "2026-10-01", to: "2026-10-31" });
  assert.deepEqual(pipelines[0][0].$match.createdAt, {
    $type: "date",
    $gte: new Date("2026-10-01T00:00:00Z"),
    $lt: new Date("2026-11-01T00:00:00Z"),
  });
  assert.equal(snapshot.series.every((series) => series.points[0].from === "2026-10-01" && series.points[0].to === "2026-10-31"), true);
});

test("A: day metrics stop at yesterday and apply minGroupSize to every day bucket", async () => {
  const daily = base({ name: "visits", collection: "visits", granularity: "day", minGroupSize: 2 });
  const docs = [
    payment("2026-11-16", "pro", 1),
    payment("2026-11-16", "pro", 1),
    payment("2026-11-17", "pro", 1),
    payment("2026-11-18", "pro", 1),
    payment("2026-11-18", "pro", 1),
  ];
  const { snapshot, pipelines } = await snapshotAt(CLOSED, { from: "2026-11-15", to: "2026-11-30" }, docs, [daily]);
  assert.deepEqual(snapshot.period, { from: "2026-11-15", to: "2026-11-17" });
  assert.deepEqual(pipelines[0][0].$match.createdAt.$lt, new Date("2026-11-18T00:00:00Z"));
  assert.deepEqual(
    snapshot.series[0].points.map((point) => [point.from, point.value]),
    [
      ["2026-11-15", null],
      ["2026-11-16", 2],
      ["2026-11-17", null],
    ]
  );
});

test("A: a request with no closed day for a day metric queries nothing", async () => {
  const daily = base({ name: "visits", collection: "visits", granularity: "day" });
  const { snapshot, pipelines } = await snapshotAt(CLOSED, { from: "2026-11-18", to: "2026-11-18" }, PAYMENTS, [daily]);
  assert.equal(pipelines.length, 0);
  assert.deepEqual(snapshot.series[0].points, []);
  assert.deepEqual(snapshot.notes, ["visits: no closed day in the period"]);
  assert.deepEqual(snapshot.period, { from: "2026-11-18", to: "2026-11-18" });
});

test("A: a month metric without dimensions and minGroupSize 1 still reports the open month as partial", async () => {
  const open = base({ name: "total", collection: "ledger", valueExpr: "$amount", minGroupSize: 1 });
  const { snapshot } = await snapshotAt(OPEN, { from: "2026-10-01", to: "2026-10-15" }, PAYMENTS, [open]);
  assert.deepEqual(snapshot.series[0].points, [
    { from: "2026-10-01", to: "2026-10-31", value: 10649, completeness: "partial" },
  ]);
  assert.deepEqual(snapshot.notes, []);
});

test("A: rows returned for a withheld or unrequested period are never emitted", async () => {
  const metrics = parse([base({ dimensions: ["plan"] })]);
  const { manager } = makeManager([org("demo", "shop", { metrics })], {
    aggregateResult: () => [
      { _id: { period: "2026-10", d0: "pro" }, value: 50, count: 5 },
      { _id: { period: "2026-11", d0: "pro" }, value: 4999, count: 9 },
    ],
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-11-18" }, { now: CLOSED });
  assert.equal(JSON.stringify(snapshot).includes("4999"), false);
  assert.deepEqual(snapshot.series[0].points, [
    { from: "2026-10-01", to: "2026-10-31", value: 50, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-30", value: null, completeness: "partial" },
  ]);
});

test("A: a truncated result drops the period cut in half instead of emitting a partial total", async () => {
  const rows = [
    { _id: { period: "2026-09", d0: "a" }, value: 10, count: 5 },
    { _id: { period: "2026-09", d0: "b" }, value: 20, count: 5 },
    { _id: { period: "2026-10", d0: "a" }, value: 30, count: 5 },
    { _id: { period: "2026-10", d0: "b" }, value: 40, count: 5 },
  ];
  const metrics = parse([base({ dimensions: ["plan"] })]);
  const run = async (maxRows, documents) => {
    const { manager } = makeManager([org("demo", "shop", { metrics })], { aggregateResult: () => documents });
    return collectSourceSnapshot(manager, { from: "2026-09-01", to: "2026-10-31" }, { now: CLOSED, maxRows });
  };
  const cut = await run(3, rows);
  assert.deepEqual(
    cut.series.map((series) => [series.dimensions.plan, series.points.map((point) => point.value)]),
    [
      ["a", [10, null]],
      ["b", [20, null]],
    ]
  );
  assert.match(cut.notes.join("|"), /more than 3 groups returned/);
  const clean = await run(2, rows.slice(0, 3));
  assert.deepEqual(
    clean.series.map((series) => [series.dimensions.plan, series.points.map((point) => point.value)]),
    [
      ["a", [10, null]],
      ["b", [20, null]],
    ]
  );
  const single = await run(1, rows.slice(0, 2));
  assert.equal(single.series.every((series) => series.points.every((point) => point.value === null)), true);
});

const REFUSED_VALUE_EXPRESSIONS = [
  [{ $getField: "amount" }, "operator $getField"],
  [{ $add: [{ $getField: { field: "amount", input: "$$ROOT" } }, 0] }, "operator $getField"],
  [{ $objectToArray: "$$ROOT" }, "operator $objectToArray"],
  [{ $let: { vars: { a: "$amount" }, in: "$$a" } }, "operator $let"],
  [{ $literal: 4999 }, "operator $literal"],
  [{ $function: { body: "return 1", args: [], lang: "js" } }, "operator $function"],
  [{ $strLenCP: "$plan" }, "operator $strLenCP"],
  [{ $indexOfCP: ["$plan", "a"] }, "operator $indexOfCP"],
  [{ $concat: ["$plan", "x"] }, "operator $concat"],
  [{ $toString: "$amount" }, "operator $toString"],
  [{ $sum: ["$amount", 1] }, "operator $sum"],
  [{ $add: ["$$ROOT.amount", 1] }, "variable $$ROOT"],
  [{ $add: ["$$CURRENT.amount", 1] }, "variable $$CURRENT"],
  [{ $multiply: ["$amount", "$$NOW"] }, "variable $$NOW"],
  [{ $cond: { if: { $eq: ["$$ROOT._id", 1] }, then: 1, else: 0 } }, "variable $$ROOT"],
];

const REFUSED_MATCHES = [
  [{ $where: "this.amount > 1" }, "operator $where"],
  [{ $expr: { $eq: ["$$ROOT._id", 1] } }, "variable $$ROOT"],
  [{ $expr: { $gt: [{ $getField: "amount" }, 1] } }, "operator $getField"],
  [{ $expr: { $let: { vars: { a: 1 }, in: "$$a" } } }, "operator $let"],
  [{ $expr: { $gt: [{ $strLenCP: "$plan" }, 3] } }, "operator $strLenCP"],
  [{ plan: { $regex: "^a" } }, "operator $regex"],
  [{ items: { $elemMatch: { qty: 1 } } }, "operator $elemMatch"],
  [{ $nor: [{ plan: "a" }] }, "operator $nor"],
  [{ tags: { $size: 1 } }, "operator $size"],
  [{ plan: { $not: { $regex: "a" } } }, "operator $regex"],
  [{ plan: "$$ROOT" }, "variable $$ROOT"],
  [{ plan: { $in: ["a", "$$CURRENT"] } }, "variable $$CURRENT"],
];

test("B: every operator or variable outside the whitelist is a load error naming the metric and operator", () => {
  const cases = [
    ...REFUSED_VALUE_EXPRESSIONS.map(([valueExpr, operator]) => ["valueExpr", { valueExpr }, operator]),
    ...REFUSED_MATCHES.map(([match, operator]) => ["match", { match }, operator]),
  ];
  for (const [part, overrides, operator] of cases) {
    assert.throws(
      () => parse([base(overrides)]),
      (error) => {
        assert.match(error.message, /Invalid metrics definition in MONGO_DEMO_METRICS_FILE/);
        assert.ok(error.message.includes(`metrics.0.${part}: ${operator} is not allowed`), error.message);
        assert.ok(error.message.includes('in metric "orders"'), error.message);
        return true;
      },
      `${part} ${JSON.stringify(overrides)}`
    );
  }
});

test("B: malformed expressions and conditions are refused", () => {
  const refused = [
    [{ valueExpr: { $add: ["$a", 1], $multiply: [1, 2] } }, /valueExpr: an expression object must have exactly one operator key/],
    [{ valueExpr: { amount: 1 } }, /valueExpr: an expression object must have exactly one operator key/],
    [{ valueExpr: { $cond: { if: true, then: 1, else: 0, other: 2 } } }, /\$cond only takes if, then and else, got "other"/],
    [{ valueExpr: { $add: ["$a b", 1] } }, /"\$a b" is not a plain "\$field\.path" reference/],
    [{ match: { customer: { plan: "pro" } } }, /match: "plan" must be written as a dotted field path/],
    [{ match: { plan: {} } }, /match: a condition object needs at least one operator/],
    [{ match: { $and: { plan: "a" } } }, /match: \$and takes an array of conditions/],
    [{ match: { $or: ["plan"] } }, /match: each condition must be an object/],
    [{ match: { plan: { $in: "a" } } }, /match: \$in takes an array/],
    [{ match: { plan: { $not: 1 } } }, /match: \$not takes an operator object/],
    [{ match: { plan: { $in: [{ a: 1 }] } } }, /match: only string, number, boolean or null literals are allowed/],
    [{ match: { plan: { $eq: { a: 1 } } } }, /match: only string, number, boolean or null literals are allowed/],
    [{ match: { "plan name": 1 } }, /match: "plan name" is not a plain field path/],
    [{ match: { $eq: 1 } }, /match: operator \$eq is not allowed at this position/],
    [{ match: { plan: { $add: [1, 2] } } }, /match: operator \$add is not allowed at this position/],
  ];
  for (const [overrides, pattern] of refused) {
    assert.throws(() => parse([base(overrides)]), pattern, JSON.stringify(overrides));
  }
});

test("B: whitelisted operators, field paths and literals are accepted", () => {
  const valueExpressions = [
    "$amount",
    3,
    { $add: ["$a", 1] },
    { $subtract: ["$a", "$b"] },
    { $multiply: ["$a", 2] },
    { $divide: ["$a", 100] },
    { $abs: "$a" },
    { $round: ["$a", 2] },
    { $cond: { if: { $gt: ["$a", 0] }, then: 1, else: 0 } },
    { $cond: [{ $eq: ["$plan", "pro"] }, "$a", 0] },
    { $ifNull: ["$a", 0] },
    { $toDouble: "$a" },
    { $toInt: "$a" },
    { $toLong: "$a" },
    { $toDecimal: "$a" },
    { $cond: [{ $and: [{ $ne: ["$a", null] }, { $or: [{ $gte: ["$a", 1] }, { $lte: ["$a", -1] }] }] }, 1, 0] },
    { $cond: [{ $not: [{ $lt: ["$a", 0] }] }, 1, 0] },
    { $cond: [{ $in: ["$plan", ["a", "b"]] }, 1, 0] },
    { $cond: [{ $eq: [{ $type: "$a" }, "double"] }, 1, 0] },
  ];
  for (const valueExpr of valueExpressions) {
    assert.deepEqual(parse([base({ valueExpr })])[0].valueExpr, valueExpr);
  }
  const matches = [
    { status: "paid", deleted: null, active: true, total: 3 },
    { tags: ["a", "b"] },
    { status: { $eq: "paid" }, total: { $gt: 1, $gte: 1, $lt: 9, $lte: 9, $ne: 5 } },
    { plan: { $in: ["a", "b"] }, tier: { $nin: [1, 2] } },
    { archived: { $exists: false }, total: { $type: ["double", "int"] } },
    { total: { $not: { $gt: 100 } } },
    { $and: [{ status: "paid" }, { $or: [{ plan: "a" }, { plan: "b" }] }] },
    { $expr: { $gt: [{ $multiply: ["$qty", "$price"] }, 10] } },
    { note: "$literal text" },
  ];
  for (const match of matches) {
    assert.deepEqual(parse([base({ match })])[0].match, match);
  }
});

test("B: every field path goes through the denylist, dateField included", () => {
  const refused = [
    [{ dateField: "birthDate" }, /metrics\.0\.dateField: field "birthDate" is not allowed in metric "orders"/],
    [{ dateField: "lastLoginAt" }, /metrics\.0\.dateField: field "lastLoginAt"/],
    [{ dateField: "user.createdAt" }, /metrics\.0\.dateField: field "user\.createdAt"/],
    [{ valueExpr: { $cond: { if: { $gt: ["$cep", 0] }, then: 1, else: 0 } } }, /valueExpr: field "cep"/],
    [{ match: { $expr: { $eq: ["$remoteAddr", "x"] } } }, /match: field "remoteAddr"/],
    [{ match: { total: { $not: { $gt: 1 } }, "owner.ssn": { $exists: true } } }, /match: field "owner\.ssn"/],
  ];
  for (const [overrides, pattern] of refused) {
    assert.throws(() => parse([base(overrides)]), pattern, JSON.stringify(overrides));
  }
  assert.equal(parse([base({ dateField: "paymentDate" })])[0].dateField, "paymentDate");
});

test("C: metrics sharing a collection may differ only in name, unit and valueExpr", () => {
  const refused = [
    [{ dimensions: ["plan"] }, "dimensions"],
    [{ minGroupSize: 10 }, "minGroupSize"],
    [{ match: { status: "refunded" } }, "match"],
    [{ granularity: "day" }, "granularity"],
    [{ dateField: "paymentDate" }, "dateField"],
    [{ maxDistinct: 10 }, "maxDistinct"],
    [{ project: "other" }, "project"],
  ];
  const first = base({ name: "paid_total", match: { status: "paid" }, project: "store" });
  for (const [overrides, field] of refused) {
    const second = base({ name: "second", match: { status: "paid" }, project: "store", ...overrides });
    assert.throws(
      () => parse([first, second]),
      (error) => {
        assert.match(error.message, /metrics\.1\.collection: /);
        assert.ok(
          error.message.includes(`metrics "paid_total@store" and "${second.project ? `second@${second.project}` : "second"}"`),
          error.message
        );
        assert.ok(error.message.includes(`both use collection "shop.orders" but differ in ${field}`), error.message);
        assert.match(error.message, /may differ only in name, unit and valueExpr/);
        return true;
      },
      field
    );
  }
  assert.throws(
    () => parse([base({ name: "a" }), base({ name: "b", match: { status: "paid" } })]),
    /metrics "a" and "b" both use collection "shop\.orders" but differ in match/
  );
  assert.throws(
    () => parse([base({ name: "a", dimensions: ["plan"], allowDimensions: [] }), base({ name: "b", dimensions: ["planName"], allowDimensions: ["planName"] })]),
    /differ in dimensions/
  );
  const shared = parse([
    base({ name: "revenue", unit: "BRL", valueExpr: "$amount", match: { status: "paid" }, dimensions: ["plan", "region"] }),
    base({ name: "orders", unit: "count", match: { status: "paid" }, dimensions: ["region", "plan"] }),
    base({ name: "average_base", unit: "BRL", valueExpr: { $divide: ["$amount", 100] }, match: { status: "paid" }, dimensions: ["plan", "region"] }),
    base({ name: "other_db", database: "archive", dimensions: ["status"] }),
    base({ name: "other_collection", collection: "refunds", granularity: "day", minGroupSize: 20 }),
  ]);
  assert.equal(shared.length, 5);
});

test("C: the snapshot emits only value, never the internal document count", async () => {
  const { snapshot } = await snapshotAt(CLOSED, { from: "2026-09-01", to: "2026-10-31" });
  for (const series of snapshot.series) {
    assert.deepEqual(Object.keys(series).sort(), ["dimensions", "metric", "points", "unit"]);
    for (const point of series.points) assert.deepEqual(Object.keys(point).sort(), ["completeness", "from", "to", "value"]);
  }
  assert.equal(JSON.stringify(snapshot).includes('"count"'), false);
});

test('C: a real dimension value "(other)" never collides with the synthetic (other) group', async () => {
  const metrics = parse([base({ dimensions: ["plan"] })]);
  const { manager } = makeManager([org("demo", "shop", { metrics })], {
    aggregateResult: () => [
      { _id: { period: "2026-10", d0: "(other)" }, value: 70, count: 7 },
      { _id: { period: "2026-10", d0: "rare-a" }, value: 3, count: 3 },
      { _id: { period: "2026-10", d0: "rare-b" }, value: 2, count: 2 },
    ],
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, { now: CLOSED });
  const labels = snapshot.series.map((series) => series.dimensions.plan);
  assert.deepEqual(labels, ["(other)", "(other: value)"]);
  assert.equal(new Set(labels).size, labels.length);
  assert.equal(snapshot.series[0].points[0].value, 5);
  assert.equal(snapshot.series[1].points[0].value, 70);
});

function healthManager(metrics, latest = "2026-11-17T10:00:00.000Z") {
  return makeManager([org("demo", "shop", { metrics })], {
    aggregateResult: (pipeline) => {
      if (pipeline.some((stage) => "$count" in stage)) return [{ distinct: 1 }];
      return [{ value: new Date(latest) }];
    },
  }).manager;
}

test("D: health details are scalars only; overriddenDimensions is a comma-joined string", async () => {
  const metrics = parse([
    base({ dimensions: ["planName", "country", "paid"], allowDimensions: ["planName", "country", "paid"] }),
  ]);
  const health = await collectSourceHealth(healthManager(metrics), CLOSED);
  assert.equal(health.details["demo.orders.overriddenDimensions"], "planName,paid");
  for (const [key, value] of Object.entries(health.details)) {
    const scalar = value === null || ["string", "boolean"].includes(typeof value) || Number.isFinite(value);
    assert.equal(scalar, true, `${key} is not a scalar`);
  }
});

test("D: latestDataAt is reported at month precision only", async () => {
  const metrics = parse([base()]);
  const health = await collectSourceHealth(healthManager(metrics), CLOSED);
  assert.equal(health.details["demo.orders.latestDataAt"], "2026-11");
  assert.equal(health.latestDataAt, "2026-11-01");
  assert.deepEqual(health.coverage, { from: null, to: "2026-11-01" });
  assert.equal(JSON.stringify(health).includes("2026-11-17"), false);

  const zoned = await collectSourceHealth(healthManager(metrics, "2026-11-01T01:00:00.000Z"), CLOSED, "America/Sao_Paulo");
  assert.equal(zoned.details["demo.orders.latestDataAt"], "2026-10");
  assert.equal(zoned.latestDataAt, "2026-10-01");
});

test("E: the denylist refuses cep, rg, dob, login, ssn, pix and remote address fields", () => {
  const refused = [
    "cep",
    "CEP",
    "cepCode",
    "shipping.cep",
    "rg",
    "RG",
    "rgNumber",
    "dob",
    "DOB",
    "login",
    "lastLogin",
    "loginCount",
    "ssn",
    "SSN",
    "customer_ssn",
    "pix",
    "chavePix",
    "chave_pix",
    "chavepix",
    "pixKey",
    "remoteAddr",
    "remote_addr",
    "remoteAddress",
  ];
  for (const field of refused) {
    assert.throws(() => parse([base({ dimensions: [field] })]), /is not allowed as a dimension/, field);
  }
  const accepted = ["accepted", "concept", "orgUnit", "process", "category"];
  for (const field of accepted) {
    assert.deepEqual(parse([base({ dimensions: [field] })])[0].dimensions, [field]);
  }
});

const ZONE = "America/Sao_Paulo";

async function zonedSnapshot(now, range, docs, metrics) {
  const { manager, pipelines } = makeManager([org("demo", "shop", { metrics: parse(metrics) })], {
    aggregateResult: simulate(docs),
  });
  const snapshot = await collectSourceSnapshot(manager, range, { now, timezone: ZONE });
  return { snapshot, pipelines };
}

function pointValues(snapshot) {
  const values = {};
  for (const series of snapshot.series) {
    for (const point of series.points) values[`${series.metric}|${JSON.stringify(series.dimensions)}|${point.from}`] = point.value;
  }
  return values;
}

const STRING_DATE_DOCS = [
  ...[2, 9, 16, 23, 30].map((dayOfMonth) => ({ createdAt: new Date(`2026-10-${String(dayOfMonth).padStart(2, "0")}T15:00:00Z`), amount: 100 })),
  ...[3, 10, 17, 24, 29].map((dayOfMonth) => ({ createdAt: new Date(`2026-11-${String(dayOfMonth).padStart(2, "0")}T15:00:00Z`), amount: 100 })),
];
const STRING_DATES = [
  { createdAt: "2026-11-01T01:00:00Z", amount: 4999 },
  { createdAt: "2026-10-15", amount: 777 },
  { createdAt: "2026-11-12T10:00:00-03:00", amount: 333 },
];
const STRING_METRICS = [
  base({ name: "total", collection: "ledger", valueExpr: "$amount", minGroupSize: 1 }),
  base({ name: "daily", collection: "daily", valueExpr: "$amount", granularity: "day", minGroupSize: 1 }),
];

test("F: the exact repro, a string date never changes any bucket across requested ranges", async () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const docs = [...STRING_DATE_DOCS, ...STRING_DATES];
  const october = (await zonedSnapshot(now, { from: "2026-10-01", to: "2026-10-31" }, docs, STRING_METRICS)).snapshot;
  const both = (await zonedSnapshot(now, { from: "2026-10-01", to: "2026-11-30" }, docs, STRING_METRICS)).snapshot;
  const total = (snapshot, from) => snapshot.series.find((series) => series.metric === "total").points.find((point) => point.from === from).value;
  assert.equal(total(october, "2026-10-01"), 500);
  assert.equal(total(both, "2026-10-01"), 500);
  assert.equal(total(both, "2026-11-01"), 500);
  const ranges = [];
  for (const from of ["2026-09-20", "2026-10-01", "2026-10-15", "2026-10-31", "2026-11-01"]) {
    for (const to of ["2026-10-14", "2026-10-31", "2026-11-01", "2026-11-15", "2026-11-30", "2026-12-09"]) {
      if (to >= from) ranges.push({ from, to });
    }
  }
  for (const range of ranges) {
    const withStrings = (await zonedSnapshot(now, range, docs, STRING_METRICS)).snapshot;
    const dateOnly = (await zonedSnapshot(now, range, STRING_DATE_DOCS, STRING_METRICS)).snapshot;
    assert.deepEqual(pointValues(withStrings), pointValues(dateOnly), JSON.stringify(range));
    assert.equal(withStrings.revision, dateOnly.revision, JSON.stringify(range));
    const text = JSON.stringify({ ...withStrings, revision: "" });
    for (const leaked of ["4999", "777", "333"]) assert.equal(text.includes(leaked), false);
  }
});

test("F: the window matches only BSON dates in the fixed snapped zone window", async () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const { pipelines } = await zonedSnapshot(now, { from: "2026-10-15", to: "2026-10-20" }, STRING_DATE_DOCS, STRING_METRICS);
  assert.deepEqual(pipelines[0][0].$match, {
    createdAt: { $type: "date", $gte: new Date("2026-10-01T03:00:00Z"), $lt: new Date("2026-11-01T03:00:00Z") },
  });
  assert.deepEqual(pipelines[1][0].$match, {
    createdAt: { $type: "date", $gte: new Date("2026-10-15T03:00:00Z"), $lt: new Date("2026-10-21T03:00:00Z") },
  });
  assert.equal(JSON.stringify(pipelines).includes("$convert"), false);
  assert.equal(JSON.stringify(pipelines).includes("$or"), false);
});

test("F: Date documents at local month and year boundaries land in the right bucket in America/Sao_Paulo", async () => {
  const at = (iso, amount) => ({ createdAt: new Date(iso), amount });
  const docs = [
    at("2026-10-01T02:59:59.999Z", 1),
    at("2026-10-01T03:00:00.000Z", 10),
    at("2026-11-01T02:59:59.999Z", 100),
    at("2026-11-01T03:00:00.000Z", 1000),
    at("2027-01-01T02:59:59.999Z", 10000),
    at("2027-01-01T03:00:00.000Z", 100000),
  ];
  const now = new Date("2027-02-10T12:00:00Z");
  const run = async (range) => pointValues((await zonedSnapshot(now, range, docs, STRING_METRICS)).snapshot);
  const all = await run({ from: "2026-09-01", to: "2027-01-31" });
  assert.equal(all['total|{}|2026-09-01'], 1);
  assert.equal(all['total|{}|2026-10-01'], 110);
  assert.equal(all['total|{}|2026-11-01'], 1000);
  assert.equal(all['total|{}|2026-12-01'], 10000);
  assert.equal(all['total|{}|2027-01-01'], 100000);
  assert.equal(all['daily|{}|2026-09-30'], 1);
  assert.equal(all['daily|{}|2026-10-01'], 10);
  assert.equal(all['daily|{}|2026-10-31'], 100);
  assert.equal(all['daily|{}|2026-12-31'], 10000);
  assert.equal(all['daily|{}|2027-01-01'], 100000);
  const december = await run({ from: "2026-12-31", to: "2026-12-31" });
  assert.equal(december['total|{}|2026-12-01'], 10000);
  assert.equal(december['daily|{}|2026-12-31'], 10000);
  assert.equal(Object.values(december).includes(100000), false);
  const { pipelines } = await zonedSnapshot(now, { from: "2026-12-31", to: "2026-12-31" }, docs, STRING_METRICS);
  assert.deepEqual(pipelines[0][0].$match.createdAt, {
    $type: "date",
    $gte: new Date("2026-12-01T03:00:00Z"),
    $lt: new Date("2027-01-01T03:00:00Z"),
  });
});

test("F: source_health reports string dates in the 90-day window as a problem without exposing values", async () => {
  const metrics = parse([base({ name: "total", collection: "ledger", valueExpr: "$amount", minGroupSize: 1 })]);
  const docs = [...STRING_DATE_DOCS, ...STRING_DATES, { createdAt: "2026-01-02T00:00:00Z", amount: 1 }];
  const { manager, aggregateOptions } = makeManager([org("demo", "shop", { metrics })], { aggregateResult: simulate(docs) });
  const health = await collectSourceHealth(manager, CLOSED, ZONE);
  assert.equal(health.ok, false);
  assert.deepEqual(health.problems, ["demo/total: dateField is not stored as a date in 3 documents; those are ignored"]);
  assert.equal(health.details["demo.total.nonDateDocuments"], 3);
  assert.equal(health.details["demo.total.latestDataAt"], "2026-11");
  const text = JSON.stringify(health);
  for (const leaked of ["2026-11-01T01", "2026-10-15", "2026-11-12T10", "4999"]) assert.equal(text.includes(leaked), false);
  assert.equal(aggregateOptions.every((options) => Number.isInteger(options.maxTimeMS) && options.maxTimeMS > 0), true);

  const clean = makeManager([org("demo", "shop", { metrics })], { aggregateResult: simulate(STRING_DATE_DOCS) });
  const cleanHealth = await collectSourceHealth(clean.manager, CLOSED, ZONE);
  assert.deepEqual(cleanHealth.problems, []);
  assert.equal(cleanHealth.details["demo.total.nonDateDocuments"], 0);
  const counter = clean.pipelines.find((pipeline) => pipeline.some((stage) => stage.$count === "nonDate"));
  assert.deepEqual(counter[0].$match, { createdAt: { $type: "string", $gte: "2026-08-20", $lt: "2026-11-20" } });
  assert.equal(counter.some((stage) => "$limit" in stage), true);
});

test("G: short denylist tokens are refused at the start or end of a segment, not only as whole words", () => {
  const refused = [
    "pixkey",
    "pixchave",
    "nrpix",
    "nrcep",
    "cepcliente",
    "rgcliente",
    "nrrg",
    "customerssn",
    "ssncliente",
    "clientip",
    "ipcliente",
    "dobcliente",
    "clientdob",
    "cpfcliente",
    "nrcpf",
    "cnpjempresa",
    "empresacnpj",
    "buyer.pixkey",
    "PixKey",
    "pixels",
    "ipsum",
    "dobra",
    "org",
    "membership",
  ];
  for (const field of refused) {
    assert.throws(() => parse([base({ dimensions: [field] })]), /is not allowed as a dimension/, field);
  }
  const accepted = [
    "recipe",
    "exception",
    "receipt",
    "principal",
    "shipping",
    "region",
    "description",
    "tipo",
    "concept",
    "accepted",
    "process",
    "orgUnit",
    "category",
    "plan",
    "status",
  ];
  for (const field of accepted) {
    assert.deepEqual(parse([base({ dimensions: [field] })])[0].dimensions, [field], field);
  }
  assert.throws(() => parse([base({ dateField: "pixAt" })]), /metrics\.0\.dateField/);
  assert.throws(() => parse([base({ valueExpr: "$amountssn" })]), /metrics\.0\.valueExpr/);
});

async function rowsSnapshot(metrics, rows, range = { from: "2026-09-01", to: "2026-10-31" }) {
  const { manager } = makeManager([org("demo", "shop", { metrics: parse(metrics) })], { aggregateResult: () => rows });
  return collectSourceSnapshot(manager, range, { now: CLOSED });
}

const NO_DATA = "orders: no publishable data for this period";

test("H: a period with no documents and one with 1..k-1 documents produce the same snapshot and note", async () => {
  const plain = [base()];
  const october = { _id: { period: "2026-10" }, value: 50, count: 5 };
  const empty = await rowsSnapshot(plain, [october]);
  for (const small of [1, 2, 4]) {
    const suppressed = await rowsSnapshot(plain, [{ _id: { period: "2026-09" }, value: 7 * small, count: small }, october]);
    assert.deepEqual(suppressed, empty, `count ${small}`);
  }
  assert.deepEqual(empty.notes, [NO_DATA]);

  const dimensioned = [base({ dimensions: ["plan"] })];
  const pro = (period) => ({ _id: { period, d0: "pro" }, value: 100, count: 10 });
  const baseline = await rowsSnapshot(dimensioned, [pro("2026-10")]);
  const variants = [
    [pro("2026-10"), { _id: { period: "2026-09", d0: "free" }, value: 3, count: 1 }],
    [pro("2026-10"), { _id: { period: "2026-09", d0: "free" }, value: 3, count: 2 }, { _id: { period: "2026-09", d0: "gold" }, value: 9, count: 2 }],
    [pro("2026-10"), { _id: { period: "2026-10", d0: "tiny" }, value: 1, count: 1 }],
  ];
  for (const rows of variants) assert.deepEqual(await rowsSnapshot(dimensioned, rows), baseline, JSON.stringify(rows));
  assert.deepEqual(baseline.notes, [NO_DATA]);

  const nothing = await rowsSnapshot(dimensioned, []);
  const allSmall = await rowsSnapshot(dimensioned, [
    { _id: { period: "2026-09", d0: "a" }, value: 1, count: 1 },
    { _id: { period: "2026-10", d0: "b" }, value: 2, count: 3 },
  ]);
  assert.deepEqual(allSmall, nothing);
  assert.deepEqual(nothing.notes, [NO_DATA]);
});

test("H: notes never carry a count of suppressed groups and stay silent when every point is published", async () => {
  const dimensioned = [base({ dimensions: ["plan"] })];
  const rows = [
    { _id: { period: "2026-09", d0: "pro" }, value: 100, count: 10 },
    { _id: { period: "2026-10", d0: "pro" }, value: 100, count: 10 },
    { _id: { period: "2026-10", d0: "rare" }, value: 1, count: 1 },
  ];
  const snapshot = await rowsSnapshot(dimensioned, rows);
  assert.deepEqual(snapshot.notes, []);
  const many = await rowsSnapshot(dimensioned, [
    ...rows,
    ...["a", "b", "c", "d", "e"].map((plan) => ({ _id: { period: "2026-09", d0: plan }, value: 1, count: 1 })),
  ]);
  assert.deepEqual(many.series.map((series) => series.dimensions.plan), ["(other)", "pro"]);
  assert.deepEqual(many.notes, [NO_DATA]);
  for (const note of many.notes) assert.doesNotMatch(note, /\d|suppress|group/);
});

function mongoError(message, fields = {}) {
  return Object.assign(new Error(message), fields);
}

const LEAKY_ERRORS = [
  [mongoError("Failed to parse number 'maria@example.com' in $convert with no onError value", { code: 241, codeName: "ConversionFailure" }), "conversion failed"],
  [mongoError("Failed to parse number 'maria@example.com'", { codeName: "ConversionFailure" }), "conversion failed"],
  [mongoError("operation exceeded time limit near amount 4999.00", { code: 50, codeName: "MaxTimeMSExpired" }), "timeout"],
  [mongoError("connection to 10.0.0.5:27017 timed out", { name: "MongoNetworkTimeoutError" }), "timeout"],
  [mongoError('not authorized on shop to execute command { aggregate: "orders", cpf: "123.456.789-00" }', { code: 13, codeName: "Unauthorized" }), "not authorized"],
  [mongoError("Authentication failed for maria@example.com", { code: 18, codeName: "AuthenticationFailed" }), "authentication failed"],
  [mongoError("Server selection failed: 10.0.0.5:27017 maria@example.com", { name: "MongoServerSelectionError" }), "connection failed"],
  [mongoError("can't $divide by zero for maria@example.com amount 4999", { code: 2, codeName: "BadValue" }), "aggregation failed (code 2)"],
  [mongoError("unexpected value maria@example.com", { code: "EWHATEVER" }), "aggregation failed"],
  [new Error("unexpected value maria@example.com 4999"), "aggregation failed"],
  ["maria@example.com", "aggregation failed"],
];
const LEAKED = ["maria", "example.com", "4999", "123.456", "10.0.0.5", "unexpected", "parse number", "$divide"];

test("I: notes and health problems carry only a sanitised error class, never the raw database message", async () => {
  const metrics = parse([base({ dimensions: ["plan"] })]);
  for (const [error, label] of LEAKY_ERRORS) {
    const { manager } = makeManager([org("demo", "shop", { metrics })], { aggregateError: () => error });
    const snapshot = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, { now: CLOSED });
    assert.deepEqual(snapshot.notes, [`demo/orders: ${label}`], label);
    const health = await collectSourceHealth(manager, CLOSED);
    assert.deepEqual(health.problems, [`demo/orders: ${label}`], label);
    assert.equal(health.details["demo.orders.error"], label);
    const text = JSON.stringify([snapshot, health]);
    for (const leaked of LEAKED) assert.equal(text.includes(leaked), false, `${label} leaked ${leaked}`);
  }
});

test("I: a failed connection is reported by class only", async () => {
  const metrics = parse([base()]);
  const cases = [
    ["connect ECONNREFUSED 10.0.0.5:27017", "demo: connection failed (network error)", "unknown"],
    ["Server selection timed out after 10000 ms on 10.0.0.5", "demo: connection failed (timeout)", "unknown"],
    ["Authentication failed for user maria@example.com", "demo: connection failed (authentication failed)", "expired"],
  ];
  for (const [message, problem, state] of cases) {
    const { manager } = makeManager([org("demo", "shop", { metrics })], { pingError: message });
    const health = await collectSourceHealth(manager, CLOSED);
    assert.deepEqual(health.problems, [problem]);
    assert.equal(health.credential.state, state);
    const text = JSON.stringify(health);
    for (const leaked of LEAKED) assert.equal(text.includes(leaked), false, `${message} leaked ${leaked}`);
  }
});

test("I: allowlist refusals built from the configuration keep their explanation", async () => {
  const metrics = parse([base()]);
  const { manager } = makeManager([org("demo", "shop.items", { metrics })], {});
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-10-01", to: "2026-10-31" }, { now: CLOSED });
  assert.deepEqual(snapshot.notes, ['demo/orders: Collection "shop.orders" is not allowed by MONGO_DEMO_ALLOW']);
  const health = await collectSourceHealth(manager, CLOSED);
  assert.deepEqual(health.problems, ['demo/orders: Collection "shop.orders" is not allowed by MONGO_DEMO_ALLOW']);
});
