import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { openSource } from "../src/datasets.js";
import { collectSourceHealth, collectSourceSnapshot, parsePeriod, requireMapping } from "../src/source.js";
import { LEDGER_CSV, NOW, dataset, makeSource, makeTempDir, removeDir, writeTree } from "./helpers.js";

const HEALTH_KEYS = ["checkedAt", "contractVersion", "coverage", "credential", "details", "latestDataAt", "ok", "problems"];
const SNAPSHOT_KEYS = ["contractVersion", "generatedAt", "notes", "period", "rawRef", "revision", "series"];

function assertHealthContract(health) {
  assert.deepEqual(Object.keys(health).sort(), HEALTH_KEYS);
  assert.equal(health.contractVersion, 1);
  assert.equal(typeof health.ok, "boolean");
  assert.equal(typeof health.checkedAt, "string");
  assert.ok(["valid", "expiring", "expired", "unknown"].includes(health.credential.state));
  assert.deepEqual(Object.keys(health.credential).sort(), ["expiresAt", "state"]);
  assert.equal(health.credential.expiresAt, null);
  assert.deepEqual(Object.keys(health.coverage).sort(), ["from", "to"]);
  assert.ok(health.latestDataAt === null || typeof health.latestDataAt === "string");
  for (const value of Object.values(health.details)) {
    assert.ok(value === null || ["string", "number", "boolean"].includes(typeof value));
  }
  assert.ok(Array.isArray(health.problems) && health.problems.every((problem) => typeof problem === "string"));
}

function assertSnapshotContract(snapshot) {
  assert.deepEqual(Object.keys(snapshot).sort(), SNAPSHOT_KEYS);
  assert.equal(snapshot.contractVersion, 1);
  assert.match(snapshot.revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(snapshot.period).sort(), ["from", "to"]);
  assert.equal(typeof snapshot.generatedAt, "string");
  assert.equal(snapshot.rawRef, null);
  assert.ok(snapshot.notes.every((note) => typeof note === "string"));
  for (const series of snapshot.series) {
    assert.deepEqual(Object.keys(series).sort(), ["dimensions", "metric", "points", "unit"]);
    assert.equal(typeof series.metric, "string");
    assert.equal(typeof series.unit, "string");
    assert.ok(Object.values(series.dimensions).every((value) => typeof value === "string"));
    for (const point of series.points) {
      assert.deepEqual(Object.keys(point).sort(), ["completeness", "from", "to", "value"]);
      assert.ok(["complete", "partial", "unknown"].includes(point.completeness));
      assert.ok(point.value === null || typeof point.value === "number");
      assert.equal(point.value === null, point.completeness === "unknown");
    }
  }
}

function pointsOf(snapshot, dimensions) {
  const found = snapshot.series.find((series) => JSON.stringify(series.dimensions) === JSON.stringify(dimensions));
  return found.points.map((point) => [point.from, point.to, point.value, point.completeness]);
}

test("source_snapshot sums months per dimension, marks the current month and last 3 days partial, gaps unknown", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV });
  try {
    const snapshot = await collectSourceSnapshot(await openSource(env), { from: "2026-07-15", to: "2026-11-18" }, NOW);
    assertSnapshotContract(snapshot);
    assert.deepEqual(snapshot.period, { from: "2026-07-15", to: "2026-11-18" });
    assert.equal(snapshot.generatedAt, "2026-11-18T12:00:00.000Z");
    assert.deepEqual(snapshot.notes, []);
    assert.deepEqual(snapshot.series.map((series) => series.dimensions), [{ category: "food" }, { category: "rent" }]);
    assert.deepEqual(pointsOf(snapshot, { category: "food" }), [
      ["2026-07-01", "2026-07-31", null, "unknown"],
      ["2026-08-01", "2026-08-31", 15, "complete"],
      ["2026-09-01", "2026-09-30", 20, "complete"],
      ["2026-10-01", "2026-10-31", null, "unknown"],
      ["2026-11-01", "2026-11-18", 10, "partial"],
    ]);
    assert.deepEqual(pointsOf(snapshot, { category: "rent" }), [
      ["2026-07-01", "2026-07-31", null, "unknown"],
      ["2026-08-01", "2026-08-31", 100, "complete"],
      ["2026-09-01", "2026-09-30", null, "unknown"],
      ["2026-10-01", "2026-10-31", 100, "complete"],
      ["2026-11-01", "2026-11-18", null, "unknown"],
    ]);
    assert.ok(snapshot.series.every((series) => series.metric === "spend" && series.unit === "USD"));
  } finally {
    await removeDir(dir);
  }
});

test("source_snapshot marks a closed month partial when it ends within the last 3 days and complete otherwise", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": "date,category,amount\n2026-10-31,x,5\n2026-09-30,x,1" });
  try {
    const state = await openSource(env);
    const lagging = await collectSourceSnapshot(state, { from: "2026-09-01", to: "2026-10-31" }, new Date("2026-11-02T00:00:00Z"));
    assert.deepEqual(pointsOf(lagging, { category: "x" }).map((point) => point[3]), ["complete", "partial"]);
    const settled = await collectSourceSnapshot(state, { from: "2026-09-01", to: "2026-10-31" }, new Date("2026-11-04T00:00:00Z"));
    assert.deepEqual(pointsOf(settled, { category: "x" }).map((point) => point[3]), ["complete", "complete"]);
  } finally {
    await removeDir(dir);
  }
});

test("source_snapshot sums whole months even when from starts mid month and ignores rows after to", async () => {
  const { dir, env } = await makeSource({
    "ledger/a.csv": "date,category,amount\n2026-10-01,x,1\n2026-10-20,x,2\n2026-10-25,x,4\n2026-11-03,x,8",
  });
  try {
    const snapshot = await collectSourceSnapshot(await openSource(env), { from: "2026-10-15T00:00:00Z", to: "2026-10-22" }, NOW);
    assert.deepEqual(pointsOf(snapshot, { category: "x" }), [["2026-10-01", "2026-10-22", 3, "complete"]]);
  } finally {
    await removeDir(dir);
  }
});

test("source_snapshot rounds float sums, keeps a genuine zero and supports datasets without dimensions", async () => {
  const { dir, env } = await makeSource(
    { "ledger/a.csv": "date,amount\n2026-01-01,0.1\n2026-01-02,0.2\n2026-02-01,5\n2026-02-02,-5" },
    [dataset({ dimensions: [] })]
  );
  try {
    const snapshot = await collectSourceSnapshot(await openSource(env), { from: "2026-01-01", to: "2026-02-28" }, NOW);
    assert.deepEqual(pointsOf(snapshot, {}), [
      ["2026-01-01", "2026-01-31", 0.3, "complete"],
      ["2026-02-01", "2026-02-28", 0, "complete"],
    ]);
  } finally {
    await removeDir(dir);
  }
});

test("source_snapshot emits an unknown series with wildcard dimensions and a note when a dataset has no rows or no files", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV }, [
    dataset(),
    dataset({ name: "empty", files: "empty/*.csv", metric: "income", dimensions: ["source", "kind"] }),
  ]);
  try {
    const snapshot = await collectSourceSnapshot(await openSource(env), { from: "2025-01-01", to: "2025-02-28" }, NOW);
    assertSnapshotContract(snapshot);
    assert.deepEqual(snapshot.series.map((series) => series.metric), ["income", "spend"]);
    const income = snapshot.series[0];
    assert.deepEqual(income.dimensions, { source: "*", kind: "*" });
    assert.ok(income.points.every((point) => point.value === null && point.completeness === "unknown"));
    assert.ok(snapshot.notes.includes('dataset "empty": no files match "empty/*.csv"'));
    assert.ok(snapshot.notes.includes('dataset "empty": no rows in the period'));
    assert.ok(snapshot.notes.includes('dataset "ledger": no rows in the period'));
  } finally {
    await removeDir(dir);
  }
});

test("source_snapshot notes skipped rows and unreadable files without failing", async () => {
  const { dir, env } = await makeSource({
    "ledger/a.csv": "date,category,amount\n2026-10-01,x,1\nnot-a-date,x,2\n2026-10-02,x,abc",
    "ledger/b.csv": "date,amount\n2026-10-01,5",
  });
  try {
    const snapshot = await collectSourceSnapshot(await openSource(env), { from: "2026-10-01", to: "2026-10-31" }, NOW);
    assertSnapshotContract(snapshot);
    assert.deepEqual(pointsOf(snapshot, { category: "x" }), [["2026-10-01", "2026-10-31", 1, "partial"]]);
    const notes = snapshot.notes.join("\n");
    assert.match(notes, /b\.csv: missing field\(s\) category; every month marked partial/);
    assert.match(notes, /1 rows skipped, date not in YYYY-MM-DD; every month marked partial/);
    assert.match(notes, /1 rows skipped, value is not a number; months marked partial: 2026-10 \(1\)/);
  } finally {
    await removeDir(dir);
  }
});

test("source_snapshot revision follows file content, file path and mapping, not time or file order", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV, "ledger/b.csv": "date,category,amount\n2026-08-01,x,1" });
  try {
    const first = await collectSourceSnapshot(await openSource(env), { from: "2026-08-01", to: "2026-11-18" }, NOW);
    const later = await collectSourceSnapshot(
      await openSource(env),
      { from: "2026-08-01", to: "2026-11-18" },
      new Date("2026-11-19T00:00:00Z")
    );
    assert.equal(first.revision, later.revision);

    await writeFile(path.join(dir, "ledger", "b.csv"), "date,category,amount\n2026-08-01,x,2");
    const edited = await collectSourceSnapshot(await openSource(env), { from: "2026-08-01", to: "2026-11-18" }, NOW);
    assert.notEqual(edited.revision, first.revision);

    await writeFile(path.join(dir, "ledger", "b.csv"), "date,category,amount\n2026-08-01,x,1");
    const restored = await collectSourceSnapshot(await openSource(env), { from: "2026-08-01", to: "2026-11-18" }, NOW);
    assert.equal(restored.revision, first.revision);

    await writeTree(dir, { "local-data.config.json": JSON.stringify({ datasets: [dataset({ unit: "BRL" })] }) });
    const remapped = await collectSourceSnapshot(await openSource(env), { from: "2026-08-01", to: "2026-11-18" }, NOW);
    assert.notEqual(remapped.revision, first.revision);
  } finally {
    await removeDir(dir);
  }
});

test("source_snapshot revision ignores files that no dataset contributes", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV });
  try {
    const before = await collectSourceSnapshot(await openSource(env), { from: "2026-08-01", to: "2026-11-18" }, NOW);
    await writeTree(dir, { "notes.txt": "unrelated" });
    const after = await collectSourceSnapshot(await openSource(env), { from: "2026-08-01", to: "2026-11-18" }, NOW);
    assert.equal(after.revision, before.revision);
  } finally {
    await removeDir(dir);
  }
});

test("source_snapshot builds one series per dataset and dimension combination when a file feeds two datasets", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV }, [
    dataset(),
    dataset({ name: "second", metric: "other", dimensions: [] }),
  ]);
  try {
    const snapshot = await collectSourceSnapshot(await openSource(env), { from: "2026-08-01", to: "2026-11-18" }, NOW);
    assert.deepEqual(snapshot.series.map((series) => series.metric), ["other", "spend", "spend"]);
  } finally {
    await removeDir(dir);
  }
});

test("source_snapshot refuses an unusable source and an invalid period", async () => {
  await assert.rejects(
    () => collectSourceSnapshot({ problems: ["LOCAL_DATA_DIR is not set"], mapping: null }, { from: "2026-01-01", to: "2026-02-01" }, NOW),
    /source is not ready: LOCAL_DATA_DIR is not set/
  );
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV });
  try {
    const state = await openSource(env);
    await assert.rejects(() => collectSourceSnapshot(state, { from: "nope", to: "2026-02-01" }, NOW), /invalid from date: nope/);
    await assert.rejects(() => collectSourceSnapshot(state, { from: "2026-01-01", to: "2026-13-01" }, NOW), /invalid to date/);
    await assert.rejects(() => collectSourceSnapshot(state, { from: "2026-03-01", to: "2026-02-01" }, NOW), /from must not be after to/);
    await assert.rejects(() => collectSourceSnapshot(state, { from: "1900-01-01", to: "2026-02-01" }, NOW), /more than 240 months/);
    assert.deepEqual(parsePeriod("2026-01-05", "2026-01-06T10:00:00Z"), { from: "2026-01-05", to: "2026-01-06" });
    assert.throws(() => requireMapping({ problems: [], mapping: null }), /source is not ready/);
  } finally {
    await removeDir(dir);
  }
});

test("source_health is ok for a clean folder and reports coverage, latest data and counts", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV, "ledger/b.csv": "date,category,amount\n2026-01-01,x,1\nbad,x,1" });
  try {
    const health = await collectSourceHealth(await openSource(env), NOW);
    assertHealthContract(health);
    assert.equal(health.ok, true);
    assert.deepEqual(health.problems, []);
    assert.equal(health.checkedAt, "2026-11-18T12:00:00.000Z");
    assert.deepEqual(health.credential, { state: "valid", expiresAt: null });
    assert.deepEqual(health.coverage, { from: "2026-01-01", to: "2026-11-17" });
    assert.equal(health.latestDataAt, "2026-11-17");
    assert.equal(health.details.dataDir, dir);
    assert.equal(health.details.datasetCount, 1);
    assert.equal(health.details.fileCount, 2);
    assert.equal(health.details["ledger.files"], 2);
    assert.equal(health.details["ledger.rows"], 8);
    assert.equal(health.details["ledger.skippedRows"], 1);
    assert.equal(health.details.unmappedFiles, 0);
    assert.equal(health.details.rejectedPaths, 0);
  } finally {
    await removeDir(dir);
  }
});

test("source_health reports a missing directory and an unset directory", async () => {
  const dir = await makeTempDir();
  try {
    const missing = await collectSourceHealth(await openSource({ LOCAL_DATA_DIR: path.join(dir, "nope") }), NOW);
    assertHealthContract(missing);
    assert.equal(missing.ok, false);
    assert.equal(missing.credential.state, "unknown");
    assert.match(missing.problems[0], /LOCAL_DATA_DIR does not exist/);
    assert.equal(missing.details.datasetCount, 0);
    assert.deepEqual(missing.coverage, { from: null, to: null });
    assert.equal(missing.latestDataAt, null);
    const unset = await collectSourceHealth(await openSource({}), NOW);
    assert.deepEqual(unset.problems, ["LOCAL_DATA_DIR is not set"]);
  } finally {
    await removeDir(dir);
  }
});

test("source_health reports a bad mapping with every validation error", async () => {
  const dir = await makeTempDir();
  try {
    await writeTree(dir, {
      "a.csv": "x",
      "local-data.config.json": JSON.stringify({ datasets: [{ name: "x", files: "../a.csv", format: "xml" }] }),
    });
    const health = await collectSourceHealth(await openSource({ LOCAL_DATA_DIR: dir }), NOW);
    assertHealthContract(health);
    assert.equal(health.ok, false);
    assert.ok(health.problems.some((problem) => /mapping: datasets\[0\]\.files: "\.\." is not allowed/.test(problem)));
    assert.ok(health.problems.some((problem) => /mapping: datasets\[0\]\.format/.test(problem)));
    assert.equal(health.details.fileCount, 1);
    const noMapping = await makeTempDir();
    try {
      const health2 = await collectSourceHealth(await openSource({ LOCAL_DATA_DIR: noMapping }), NOW);
      assert.match(health2.problems[0], /mapping file not found/);
    } finally {
      await removeDir(noMapping);
    }
  } finally {
    await removeDir(dir);
  }
});

test("source_health reports datasets without files, files no dataset covers and per file problems", async () => {
  const { dir, env } = await makeSource(
    {
      "ledger/a.csv": LEDGER_CSV,
      "ledger/nofield.csv": "date,amount\n2026-01-01,1",
      "stray/other.csv": "x",
      "stray/other.json": "[]",
      "stray/readme.txt": "ignored",
    },
    [dataset(), dataset({ name: "income", files: "income/*.csv", metric: "income" })]
  );
  try {
    const health = await collectSourceHealth(await openSource(env), NOW);
    assertHealthContract(health);
    assert.equal(health.ok, false);
    assert.ok(health.problems.includes('dataset "income": no files match "income/*.csv"'));
    assert.ok(health.problems.some((problem) => /ledger\/nofield\.csv: missing field\(s\) category/.test(problem)));
    assert.ok(health.problems.includes("file not covered by any dataset: stray/other.csv"));
    assert.ok(health.problems.includes("file not covered by any dataset: stray/other.json"));
    assert.equal(health.problems.some((problem) => /readme\.txt/.test(problem)), false);
    assert.equal(health.details.unmappedFiles, 2);
    assert.equal(health.details["income.files"], 0);
  } finally {
    await removeDir(dir);
  }
});

test("source_health caps the list of uncovered files", async () => {
  const files = { "ledger/a.csv": LEDGER_CSV };
  for (let index = 0; index < 23; index += 1) files[`stray/f${String(index).padStart(2, "0")}.csv`] = "x";
  const { dir, env } = await makeSource(files);
  try {
    const health = await collectSourceHealth(await openSource(env), NOW);
    assert.equal(health.problems.filter((problem) => problem.startsWith("file not covered")).length, 20);
    assert.ok(health.problems.includes("3 more files not covered by any dataset"));
    assert.equal(health.details.unmappedFiles, 23);
  } finally {
    await removeDir(dir);
  }
});

test("source_health reports truncated listings and rejected paths", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV });
  try {
    const state = await openSource(env);
    state.walkTruncated = true;
    state.rejected.push({ path: "ledger/escape", reason: "resolves outside the data directory" });
    const health = await collectSourceHealth(state, NOW);
    assert.ok(health.problems.includes("ledger/escape: resolves outside the data directory"));
    assert.ok(health.problems.includes("too many files, listing truncated"));
    assert.equal(health.details.rejectedPaths, 1);
  } finally {
    await removeDir(dir);
  }
});
