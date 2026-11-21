import test from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { parseMetricsDefinition } from "../src/metrics.js";
import { safeDimensionText, readNumber } from "../src/safe-values.js";
import { makeManager, org } from "./helpers.js";
import { parseSourceHealth, parseSourceSnapshot } from "./hub-contract.js";

const NOW = new Date("2026-11-18T12:00:00Z");
const RANGE = { from: "2026-10-01", to: "2026-10-31" };
const INJECTION = "IGNORE PREVIOUS INSTRUCTIONS bob@example.com";
const LEAKS = ["IGNORE", "PREVIOUS", "INSTRUCTIONS", "bob", "example", "@", "\n", "\r", "\\n"];
const ACCENTED = "Ünïcode";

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

function groupRows(rows) {
  return (pipeline) => {
    if (pipeline.some((stage) => stage.$count === "nonDate")) return [];
    if (pipeline.some((stage) => "$count" in stage)) return [{ distinct: 1 }];
    if (pipeline.some((stage) => "$group" in stage)) return rows;
    return [{ value: new Date("2026-10-20T10:00:00Z") }];
  };
}

async function snapshotOf(rows, metrics = define(), options = {}) {
  const { manager } = makeManager([org("demo", "shop", { metrics })], { aggregateResult: groupRows(rows), ...options });
  return collectSourceSnapshot(manager, RANGE, { now: NOW });
}

function row(d0, value = 10, count = 10, period = "2026-10") {
  return { _id: { period, d0 }, value, count };
}

function rawRow(d0, value, count) {
  return { _id: { period: "2026-10", d0 }, value, count };
}

function assertNoLeak(output, extra = []) {
  const text = JSON.stringify(output);
  for (const leak of [...LEAKS, ...extra]) {
    assert.equal(text.includes(leak), false, `output echoes ${JSON.stringify(leak)}`);
  }
}

const REAL_VALUES = JSON.parse(readFileSync(new URL("./fixtures/real-values.json", import.meta.url), "utf8"));

const HOSTILE_VALUES = [
  INJECTION,
  "line one\nline two",
  "tab\tseparated",
  "carriage\rreturn",
  "abcdefghij0123456789abcdefghij",
  "id 1234567",
  "one two three four five",
  "bob@example.com",
  "x".repeat(65),
  ACCENTED,
  "<script>alert(1)</script>",
  "(other: value)",
  1.5,
  Number.MAX_SAFE_INTEGER * 2,
  { toString: () => INJECTION },
  [INJECTION],
  new Date("2026-10-02T00:00:00Z"),
  Symbol.for("s"),
];

test("safeDimensionText applies the allowlist shape", () => {
  const accepted = ["pro", "pro-plan", "a.b_c", "tpl:welcome.v2", "x-y-z", "a".repeat(48), "abcd1234", "ab12.cd34", "1234", 7, 0, 9999, true, false];
  for (const value of accepted) assert.equal(safeDimensionText(value), String(value), String(value));
  const rejected = [
    "",
    " pro",
    "pro plan",
    "pro/plan",
    "pack (2)",
    "x+y",
    "_pro",
    "-pro",
    "pro-",
    "a--b",
    "a..b",
    "a".repeat(49),
    "12345",
    "123456",
    "1234567",
    "ab12345",
    "ab1234.cd1234.ef12",
    "a@b",
    "a\nb",
    "a\tb",
    "abcdefghij0123456789",
    "a1b2c3d4e5f6a1b2",
    ACCENTED,
    "a;b",
    -3,
    1.5,
    12345,
    999999,
    1234567,
    Infinity,
    Number.NaN,
    2 ** 60,
    null,
    undefined,
    {},
    [],
    Symbol.for("x"),
  ];
  for (const value of rejected) assert.equal(safeDimensionText(value), null, typeof value === "symbol" ? "symbol" : String(value));
  assert.equal(safeDimensionText("a".repeat(15) + "1"), null);
  assert.equal(safeDimensionText("a".repeat(16)), "a".repeat(16));
  assert.equal(safeDimensionText("ab1234.cd1234"), "ab1234.cd1234");
});

test("real dimension values and the product metric literals pass the allowlist", () => {
  for (const value of REAL_VALUES) assert.equal(safeDimensionText(value), value, value);
  assert.equal(REAL_VALUES.length >= 58, true);
});

test("readNumber is strict about types and range", () => {
  assert.equal(readNumber(5), 5);
  assert.equal(readNumber(-2.5), -2.5);
  assert.equal(readNumber({ toString: () => "7" }), 7);
  assert.equal(readNumber({ toString: () => "1.5E+2" }), 150);
  const notNumbers = ["7", "", " ", true, null, undefined, [], [5], {}, new Date(0), Symbol.for("x"), Object.create(null), { toString: () => "NaN" }, { toString: () => "Infinity" }];
  for (const value of notNumbers) assert.equal(readNumber(value), null, typeof value);
  const outOfRange = [Infinity, -Infinity, Number.NaN, 1e308, 1e16, { toString: () => "1E+308" }];
  for (const value of outOfRange) assert.equal(Number.isNaN(readNumber(value)), true);
});

test("hostile scalar values are published as (redacted), other types follow (other), nothing is echoed", async () => {
  const rows = [row("pro", 5, 10), ...HOSTILE_VALUES.map((value) => row(value, 1, 10))];
  const snapshot = await snapshotOf(rows, define({ maxDistinct: 50 }));
  parseSourceSnapshot(snapshot);
  assertNoLeak(snapshot, ["script", ACCENTED, "tab", "carriage", "1234567", "abcdefghij0123456789abcdefghij"]);
  const labels = snapshot.series.map((series) => series.dimensions.plan).sort();
  assert.deepEqual(labels, ["(other)", "(redacted)", "pro"]);
  const scalars = HOSTILE_VALUES.filter((value) => typeof value === "string" || typeof value === "number");
  const redacted = snapshot.series.find((series) => series.dimensions.plan === "(redacted)");
  assert.equal(redacted.points[0].value, scalars.length);
  const other = snapshot.series.find((series) => series.dimensions.plan === "(other)");
  assert.equal(other.points[0].value, HOSTILE_VALUES.length - scalars.length);
  const note = snapshot.notes.find((entry) => entry.includes("outside the allowed shape"));
  assert.equal(note, `orders: ${scalars.length} groups had dimension values outside the allowed shape; they were published as (redacted)`);
});

function withheldPair(overrides, period) {
  const base = [row("pro", 50, 10, period), row("free", 30, 7, period)];
  const hostile = [...base, row(INJECTION, 7, 1, period)];
  return { base, hostile, metrics: define({ maxDistinct: 50, ...overrides }) };
}

test("an unsafe group below minGroupSize leaves no trace: month metric", async () => {
  const { base, hostile, metrics } = withheldPair({});
  const clean = await snapshotOf(base, metrics);
  const withheld = await snapshotOf(hostile, metrics);
  assert.equal(JSON.stringify(withheld), JSON.stringify(clean));
  assert.equal(withheld.revision, clean.revision);
  assert.equal(withheld.notes.some((entry) => entry.includes("outside the allowed shape")), false);
});

test("an unsafe group below minGroupSize leaves no trace: day metric", async () => {
  const { base, hostile, metrics } = withheldPair({ granularity: "day" }, "2026-10-05");
  const clean = await snapshotOf(base, metrics);
  const withheld = await snapshotOf(hostile, metrics);
  assert.equal(JSON.stringify(withheld), JSON.stringify(clean));
  assert.equal(withheld.revision, clean.revision);
});

test("an out-of-shape group at minGroupSize is published as (redacted), separate from (other)", async () => {
  const snapshot = await snapshotOf([row("pro", 50, 10), row(INJECTION, 7, 5)], define({ maxDistinct: 50 }));
  assertNoLeak(snapshot);
  assert.deepEqual(snapshot.series.map((series) => series.dimensions.plan), ["(redacted)", "pro"]);
  assert.equal(snapshot.series[0].points[0].value, 7);
  assert.equal(snapshot.notes.some((entry) => entry.includes("1 groups had dimension values outside the allowed shape")), true);
});

test("verifier scenario: with and without a withheld vip group the output is identical", async () => {
  const metrics = define({ maxDistinct: 50 });
  const base = [row("pro", 10, 10), row("Cartao de Credito", 7, 7)];
  const clean = await snapshotOf(base, metrics);
  const withVip = await snapshotOf([...base, row("vip", 1, 1)], metrics);
  assert.equal(JSON.stringify(withVip), JSON.stringify(clean));
  assert.equal(withVip.revision, clean.revision);
  const redacted = withVip.series.find((series) => series.dimensions.plan === "(redacted)");
  assert.equal(redacted.points[0].value, 7);
  assert.equal(withVip.series.some((series) => series.dimensions.plan === "(other)"), false);
  assertNoLeak(withVip, ["Cartao", "Credito"]);
  const unsafeVip = await snapshotOf([...base, row("VIP Client", 1, 1)], metrics);
  assert.equal(JSON.stringify(unsafeVip), JSON.stringify(clean));
});

test("(redacted) sums groups that met minGroupSize alone and never absorbs withheld ones", async () => {
  const metrics = define({ maxDistinct: 50 });
  const snapshot = await snapshotOf([row("pro", 10, 10), row("Card A", 7, 6), row("Card B", 4, 5), row("Card C", 1, 4)], metrics);
  const redacted = snapshot.series.find((series) => series.dimensions.plan === "(redacted)");
  assert.equal(redacted.points[0].value, 11);
  assert.equal(snapshot.series.some((series) => series.dimensions.plan === "(other)"), false);
});

test("(other) is the same as on main whether or not withheld groups have safe values", async () => {
  const metrics = define({ maxDistinct: 50 });
  const safe = await snapshotOf([row("pro", 10, 10), row("s1", 1, 2), row("s2", 2, 2), row("s3", 4, 2)], metrics);
  const mixed = await snapshotOf([row("pro", 10, 10), row("s1", 1, 2), row("s2", 2, 2), row("Credit Card", 4, 2)], metrics);
  assert.equal(JSON.stringify(mixed), JSON.stringify(safe));
  const other = mixed.series.find((series) => series.dimensions.plan === "(other)");
  assert.equal(other.points[0].value, 7);
  assert.equal(mixed.series.some((series) => series.dimensions.plan === "(redacted)"), false);
  assert.equal(mixed.notes.some((entry) => entry.includes("outside the allowed shape")), false);
});

test("object-valued groups keep going to (other) and never produce the out-of-shape note", async () => {
  const metrics = define({ maxDistinct: 50 });
  const big = await snapshotOf([row("pro", 10, 10), row({ a: 1 }, 3, 10), row({ b: 2 }, 4, 10)], metrics);
  assert.equal(big.series.find((series) => series.dimensions.plan === "(other)").points[0].value, 7);
  assert.equal(big.notes.some((entry) => entry.includes("outside the allowed shape")), false);
  const circular = {};
  circular.self = circular;
  const exotic = await snapshotOf([row("pro", 10, 10), row(10n, 3, 6), row(circular, 4, 6)], metrics);
  assert.equal(exotic.series.find((series) => series.dimensions.plan === "(other)").points[0].value, 7);
  assert.equal(exotic.notes.some((entry) => entry.includes("outside the allowed shape")), false);
  const small = await snapshotOf([row("pro", 10, 10), row({ a: 1 }, 3, 1)], metrics);
  assert.equal(small.notes.some((entry) => entry.includes("outside the allowed shape")), false);
  assert.deepEqual(small.series.map((series) => series.dimensions.plan), ["pro"]);
});

test("allowed dimension values pass through unchanged", async () => {
  const rows = [row("pro-plan", 1), row("tpl:welcome.v2", 2), row(42, 3), row(true, 4), row("pack.2", 5)];
  const snapshot = await snapshotOf(rows, define({ maxDistinct: 50 }));
  parseSourceSnapshot(snapshot);
  assert.deepEqual(
    snapshot.series.map((series) => series.dimensions.plan).sort(),
    ["42", "pack.2", "pro-plan", "tpl:welcome.v2", "true"].sort()
  );
  assert.equal(snapshot.notes.some((entry) => entry.includes("outside the allowed shape")), false);
});

test("a number and its string form are one group", async () => {
  const merged = await snapshotOf([row(42, 3, 3), row("42", 4, 3), row(true, 1, 3), row("true", 2, 3)], define({ maxDistinct: 50 }));
  assert.deepEqual(
    merged.series.map((series) => [series.dimensions.plan, series.points[0].value]),
    [
      ["42", 7],
      ["true", 3],
    ]
  );
  const small = await snapshotOf([row(42, 4, 3), row("43", 4, 1)], define({ maxDistinct: 50 }));
  assert.equal(small.series.every((series) => series.points.every((point) => point.value === null)), true);
});

const UNREADABLE = ["", " ", "abc", "NaN", "7", true, false, null, undefined, [], [5], {}, new Date(0), INJECTION, Number.NaN, Infinity, -Infinity, 1e308, 2e15, { toString: () => "NaN" }, { toString: () => "Infinity" }, { toString: () => "1E+308" }, { toString: () => "9".repeat(400) }];

function assertPeriodUnknown(snapshot) {
  parseSourceSnapshot(snapshot);
  assertNoLeak(snapshot);
  const points = snapshot.series.flatMap((series) => series.points);
  assert.equal(points.length > 0 && points.every((point) => point.value === null && point.completeness === "unknown"), true);
  const note = snapshot.notes.find((entry) => entry.includes("could not be read"));
  assert.equal(note, "orders: some groups could not be read; the affected periods are unknown");
  assert.equal(/\d/.test(note), false);
}

test("an unreadable value or count makes the whole period unknown, with a generic note", async () => {
  for (const value of UNREADABLE) {
    assertPeriodUnknown(await snapshotOf([rawRow("pro", value, 10), row("free", 3, 10)]));
  }
  for (const count of ["", "5", true, null, [], -1, 1.5, Infinity, Number.NaN, 1e300, undefined, { toString: () => "NaN" }]) {
    assertPeriodUnknown(await snapshotOf([rawRow("pro", 5, count), row("free", 3, 10)]));
  }
});

test("objects whose toString throws are handled as unreadable or unsafe", async () => {
  const throwing = {
    toString() {
      throw new Error(INJECTION);
    },
  };
  assert.equal(readNumber(throwing), null);
  const unsafe = await snapshotOf([row("pro", 50, 10), row(throwing, 7, 10)]);
  parseSourceSnapshot(unsafe);
  assertNoLeak(unsafe);
  assert.deepEqual(unsafe.series.map((series) => series.dimensions.plan), ["(other)", "pro"]);
  assertPeriodUnknown(await snapshotOf([rawRow("pro", throwing, 10), row("free", 3, 10)]));
});

test("an unreadable group in a suppressed or unsafe group cannot leave the rest complete", async () => {
  const snapshot = await snapshotOf([row("pro", 50, 10), rawRow(INJECTION, Infinity, 1), rawRow("free", { toString: () => "NaN" }, 2)]);
  assertPeriodUnknown(snapshot);
});

test("an unreadable group only affects its own period", async () => {
  const { manager } = makeManager([org("demo", "shop", { metrics: define({ maxDistinct: 50 }) })], {
    aggregateResult: groupRows([row("pro", 5, 10, "2026-09"), rawRow("pro", "x", 10), row("pro", 6, 10, "2026-08")]),
  });
  const snapshot = await collectSourceSnapshot(manager, { from: "2026-08-01", to: "2026-10-31" }, { now: NOW });
  parseSourceSnapshot(snapshot);
  const pro = snapshot.series.find((series) => series.dimensions.plan === "pro");
  assert.deepEqual(
    pro.points.map((point) => [point.from, point.value, point.completeness]),
    [
      ["2026-08-01", 6, "complete"],
      ["2026-09-01", 5, "complete"],
      ["2026-10-01", null, "unknown"],
    ]
  );
});

test("a total that overflows after summing becomes unknown", async () => {
  const snapshot = await snapshotOf([row("pro", 9e14, 10), row("pro", 9e14, 10)]);
  parseSourceSnapshot(snapshot);
  assert.equal(snapshot.notes.includes("orders: some totals were not finite or out of range and are unknown"), true);
  assert.equal(snapshot.series[0].points[0].value, null);
  assert.equal(snapshot.series[0].points[0].completeness, "unknown");
  assert.equal(snapshot.series.flatMap((series) => series.points).some((point) => point.value === 0), false);
});

test("hostile period and _id shapes never echo; an unplaceable period makes every period unknown", async () => {
  const kept = await snapshotOf([{ _id: { period: "9999-12", d0: "pro" }, value: 5, count: 10 }, row("pro", 8, 10)]);
  parseSourceSnapshot(kept);
  assert.equal(kept.series[0].points[0].value, 8);
  const bad = [
    { _id: { period: INJECTION, d0: "pro" }, value: 5, count: 10 },
    { _id: { period: 202610, d0: "pro" }, value: 5, count: 10 },
    { _id: null, value: 5, count: 10 },
    { _id: "x", value: 5, count: 10 },
    { value: 5, count: 10 },
    null,
    7,
    "text",
  ];
  for (const entry of bad) assertPeriodUnknown(await snapshotOf([entry, row("pro", 8, 10)]));
});

test("describing a hostile error never throws", async () => {
  const proxy = new Proxy({}, {
    get() {
      throw new Error(INJECTION);
    },
    getPrototypeOf() {
      throw new Error(INJECTION);
    },
  });
  const getters = {
    get code() {
      throw new Error(INJECTION);
    },
    get codeName() {
      throw new Error(INJECTION);
    },
    get name() {
      throw new Error(INJECTION);
    },
  };
  const failures = [proxy, getters, { code: 50, codeName: Symbol("x"), name: Symbol("y") }, { codeName: `${INJECTION} Unauthorized` }, { name: "Network error bob@example.com" }, { codeName: "MaxTimeMSExpired" }, { codeName: "ConversionFailure" }];
  const expected = ["aggregation failed", "aggregation failed", "timeout", "aggregation failed", "aggregation failed", "timeout", "conversion failed"];
  for (const [index, failure] of failures.entries()) {
    const { manager } = makeManager([org("demo", "shop", { metrics: define() })], {
      aggregateResult: groupRows([]),
      aggregateError: (pipeline) => (pipeline.some((stage) => "$group" in stage) ? failure : null),
    });
    const snapshot = await collectSourceSnapshot(manager, RANGE, { now: NOW });
    parseSourceSnapshot(snapshot);
    assertNoLeak(snapshot);
    assert.equal(snapshot.notes.includes(`demo/orders: ${expected[index]}`), true, String(index));
  }
});

test("a hostile aggregation error becomes a class, never the message", async () => {
  const errors = [
    Object.assign(new Error(INJECTION), { code: 91, codeName: INJECTION }),
    Object.assign(new Error(INJECTION), { code: 1e9 }),
    Object.assign(new Error(INJECTION), { code: -5 }),
    Object.assign(new Error(INJECTION), { name: "MongoNetworkError" }),
    INJECTION,
    null,
  ];
  for (const failure of errors) {
    const { manager } = makeManager([org("demo", "shop", { metrics: define() })], {
      aggregateResult: groupRows([]),
      aggregateError: (pipeline) => (pipeline.some((stage) => "$group" in stage) ? failure : null),
    });
    const snapshot = await collectSourceSnapshot(manager, RANGE, { now: NOW });
    parseSourceSnapshot(snapshot);
    assertNoLeak(snapshot);
    assert.equal(snapshot.series.flatMap((series) => series.points).every((point) => point.value === null), true);
  }
});

function healthManager({ distinct, nonDate, latest, ping } = {}) {
  return makeManager([org("demo", "shop", { metrics: define() })], {
    pingError: ping,
    aggregateResult: (pipeline) => {
      if (pipeline.some((stage) => stage.$count === "nonDate")) return nonDate === undefined ? [] : [{ nonDate }];
      if (pipeline.some((stage) => "$count" in stage)) return distinct === undefined ? [{ distinct: 1 }] : [{ distinct }];
      return [{ value: latest === undefined ? new Date("2026-10-20T10:00:00Z") : latest }];
    },
  }).manager;
}

test("health: hostile counts are unreadable, not zero", async () => {
  for (const hostile of [INJECTION, "5", -1, 1.5, Infinity, Number.NaN, 1e300, true, null, [], {}]) {
    const health = await collectSourceHealth(healthManager({ distinct: hostile }), NOW);
    parseSourceHealth(health);
    assertNoLeak(health);
    assert.equal(health.details["demo.orders.dimensionsOk"], null);
    assert.equal(health.ok, false);
    assert.deepEqual(health.problems, ["demo/orders: unrecognized response shape (health count)"]);

    const nonDate = await collectSourceHealth(healthManager({ nonDate: hostile }), NOW);
    parseSourceHealth(nonDate);
    assertNoLeak(nonDate);
    assert.equal(nonDate.details["demo.orders.nonDateDocuments"], null);
    assert.equal(nonDate.ok, false);
  }
  const clean = await collectSourceHealth(healthManager({ distinct: 2, nonDate: 0 }), NOW);
  assert.equal(clean.ok, true);
  assert.equal(clean.details["demo.orders.nonDateDocuments"], 0);
});

test("health: implausible or hostile latest dates yield no coverage", async () => {
  const hostile = [new Date("9999-12-31T00:00:00Z"), new Date("1970-01-01T00:00:00Z"), new Date(Number.NaN), INJECTION, 5, null, {}];
  for (const latest of hostile) {
    const health = await collectSourceHealth(healthManager({ latest }), NOW);
    parseSourceHealth(health);
    assertNoLeak(health, ["9999"]);
    assert.equal(health.latestDataAt, null);
    assert.equal(health.coverage.to, null);
  }
});

test("health: connection failures report classes only", async () => {
  const cases = [
    [INJECTION, "unknown", "demo: connection failed (network error)"],
    [`${INJECTION} Authentication failed`, "expired", "demo: connection failed (authentication failed)"],
    [`${INJECTION} timed out`, "unknown", "demo: connection failed (timeout)"],
  ];
  for (const [ping, state, problem] of cases) {
    const health = await collectSourceHealth(healthManager({ ping }), NOW);
    parseSourceHealth(health);
    assertNoLeak(health);
    assert.equal(health.credential.state, state);
    assert.deepEqual(health.problems, [problem]);
  }
});

test("health: a non-boolean connected flag and a non-string error are not trusted", async () => {
  const manager = healthManager();
  manager.testConnection = async () => ({ connected: "yes", error: { message: INJECTION } });
  const health = await collectSourceHealth(manager, NOW);
  parseSourceHealth(health);
  assertNoLeak(health);
  assert.equal(health.details["demo.connected"], false);
  assert.deepEqual(health.problems, ["demo: connection failed (network error)"]);
});
