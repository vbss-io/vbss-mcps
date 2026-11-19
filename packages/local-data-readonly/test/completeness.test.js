import { test } from "node:test";
import assert from "node:assert/strict";
import { symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAX_FILE_BYTES, loadDataset, openSource, parseDate } from "../src/datasets.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { readRows } from "../src/tools.js";
import { NOW, dataset, makeSource, makeTempDir, removeDir, writeTree } from "./helpers.js";

const HEADER = "date,category,amount";
const AUGUST = { from: "2026-08-01", to: "2026-08-31" };

function pointsOf(snapshot, metric) {
  return snapshot.series.filter((series) => series.metric === metric).flatMap((series) => series.points.map((point) => [point.value, point.completeness]));
}

test("a dataset whose files have no valid row is a health problem", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": [HEADER, "2026-08-10,x,abc", "not-a-date,x,5"].join("\n") });
  try {
    const health = await collectSourceHealth(await openSource(env), NOW);
    assert.equal(health.ok, false);
    assert.ok(health.problems.includes('dataset "ledger": no valid rows in the 1 matched files'));
    assert.equal(health.details["ledger.rows"], 0);
    assert.equal(health.details["ledger.skippedRows"], 2);
  } finally {
    await removeDir(dir);
  }
});

test("a dataset with at least one valid row has no empty-dataset problem", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n") });
  try {
    const health = await collectSourceHealth(await openSource(env), NOW);
    assert.equal(health.ok, true);
    assert.deepEqual(health.problems, []);
  } finally {
    await removeDir(dir);
  }
});

test("files without data rows are not reported as duplicates of each other", async () => {
  const { dir, env } = await makeSource({
    "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n"),
    "ledger/empty-1.csv": HEADER,
    "ledger/empty-2.csv": HEADER,
  });
  try {
    const state = await openSource(env);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.deepEqual(loaded.duplicates, []);
    assert.equal(loaded.files.length, 3);
    const health = await collectSourceHealth(state, NOW);
    assert.equal(health.problems.some((problem) => /possible duplicate export/.test(problem)), false);
    assert.equal(health.details["ledger.possibleDuplicates"], 0);
    const snapshot = await collectSourceSnapshot(state, AUGUST, NOW);
    assert.deepEqual(snapshot.notes, []);
  } finally {
    await removeDir(dir);
  }
});

test("identical files with data rows are still reported after an empty file", async () => {
  const body = [HEADER, "2026-08-10,x,1"].join("\n");
  const { dir, env } = await makeSource({ "ledger/a.csv": body, "ledger/b.csv": body, "ledger/empty.csv": HEADER });
  try {
    const state = await openSource(env);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.deepEqual(loaded.duplicates, [{ path: "ledger/b.csv", sameAs: "ledger/a.csv" }]);
  } finally {
    await removeDir(dir);
  }
});

test("JSON items that are not objects are counted as skipped rows and mark every month partial", async () => {
  const items = [{ date: "2026-08-10", category: "x", amount: 1 }, 5, "text", null, [1, 2], { date: "2026-09-10", category: "x", amount: 2 }];
  const { dir, env } = await makeSource({ "ledger/a.json": JSON.stringify(items) }, [dataset({ format: "json", files: "ledger/*.json" })]);
  try {
    const state = await openSource(env);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.deepEqual(loaded.skipped, { invalidDate: 0, invalidValue: 0, malformed: 4 });
    assert.deepEqual(loaded.rows.map((row) => row.row), [1, 6]);
    const snapshot = await collectSourceSnapshot(state, { from: "2026-08-01", to: "2026-09-30" }, NOW);
    assert.deepEqual(pointsOf(snapshot, "spend"), [
      [1, "partial"],
      [2, "partial"],
    ]);
    assert.ok(
      snapshot.notes.includes(
        'dataset "ledger": 4 rows skipped, malformed (cell count differs from the header, or a JSON item is not an object); every month marked partial'
      )
    );
    const health = await collectSourceHealth(state, NOW);
    assert.equal(health.details["ledger.skippedRows"], 4);
    const read = await readRows(state, { dataset: "ledger" });
    assert.equal(read.skipped.malformed, 4);
  } finally {
    await removeDir(dir);
  }
});

test("a JSON array with only non-object items has no valid rows", async () => {
  const { dir, env } = await makeSource({ "ledger/a.json": "[1,2,3]" }, [dataset({ format: "json", files: "ledger/*.json" })]);
  try {
    const state = await openSource(env);
    const health = await collectSourceHealth(state, NOW);
    assert.equal(health.ok, false);
    assert.ok(health.problems.some((problem) => /missing field/.test(problem)));
  } finally {
    await removeDir(dir);
  }
});

test("an over-limit file and a broken file each produce a single snapshot note", async () => {
  const { dir, env } = await makeSource({
    "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n"),
    "ledger/broken.csv": [HEADER, '2026-08-11,x,"open'].join("\n"),
  });
  try {
    await writeFile(path.join(dir, "ledger", "huge.csv"), Buffer.alloc(MAX_FILE_BYTES + 1, "a"));
    const state = await openSource(env);
    const snapshot = await collectSourceSnapshot(state, AUGUST, NOW);
    assert.equal(snapshot.notes.filter((note) => note.includes("huge.csv")).length, 1);
    assert.equal(snapshot.notes.filter((note) => note.includes("broken.csv")).length, 1);
    const health = await collectSourceHealth(state, NOW);
    assert.equal(health.problems.filter((problem) => problem.includes("huge.csv")).length, 1);
    assert.equal(health.problems.filter((problem) => problem.includes("broken.csv")).length, 1);
  } finally {
    await removeDir(dir);
  }
});

async function twoFolderSource() {
  const outside = await makeTempDir("ldr-outside-");
  const { dir, env } = await makeSource(
    {
      "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n"),
      "other/b.csv": [HEADER, "2026-08-11,y,2"].join("\n"),
    },
    [dataset({ files: "ledger/**/*.csv" }), dataset({ name: "other", metric: "other", files: "other/**/*.csv" })]
  );
  return { dir, env, outside };
}

test("a rejected path marks partial only the datasets whose glob could match it", async () => {
  const { dir, env, outside } = await twoFolderSource();
  try {
    await writeTree(outside, { "secret.csv": "x" });
    await symlink(outside, path.join(dir, "other", "escape"), "junction");
    const state = await openSource(env);
    const snapshot = await collectSourceSnapshot(state, AUGUST, NOW);
    assert.deepEqual(pointsOf(snapshot, "spend"), [[1, "complete"]]);
    assert.deepEqual(pointsOf(snapshot, "other"), [[2, "partial"]]);
    assert.equal(snapshot.notes.filter((note) => note.includes("other/escape")).length, 1);
    assert.deepEqual(snapshot.notes.filter((note) => note.includes("file listing is incomplete")), [
      'dataset "other": file listing is incomplete; every month marked partial',
    ]);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("a rejected folder that a single-level glob cannot reach leaves that dataset complete", async () => {
  const { dir, env, outside } = await twoFolderSource();
  try {
    const state = await openSource(env);
    state.mapping.datasets[1].files = "other/*.csv";
    state.rejected.push({ path: "other/escape", reason: "resolves outside the data directory", directory: true });
    const snapshot = await collectSourceSnapshot(state, AUGUST, NOW);
    assert.deepEqual(pointsOf(snapshot, "spend"), [[1, "complete"]]);
    assert.deepEqual(pointsOf(snapshot, "other"), [[2, "complete"]]);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("a folder not read for depth marks partial only the datasets whose glob could reach it", async () => {
  const { dir, env, outside } = await twoFolderSource();
  try {
    const state = await openSource(env);
    state.depthSkipped = ["ledger/very/deep"];
    const snapshot = await collectSourceSnapshot(state, AUGUST, NOW);
    assert.deepEqual(pointsOf(snapshot, "spend"), [[1, "partial"]]);
    assert.deepEqual(pointsOf(snapshot, "other"), [[2, "complete"]]);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("a rejected path of unknown kind is treated as a possible folder", async () => {
  const { dir, env, outside } = await twoFolderSource();
  try {
    const state = await openSource(env);
    state.rejected.push({ path: "ledger", reason: "cannot be resolved" });
    const snapshot = await collectSourceSnapshot(state, AUGUST, NOW);
    assert.deepEqual(pointsOf(snapshot, "spend"), [[1, "partial"]]);
    assert.deepEqual(pointsOf(snapshot, "other"), [[2, "complete"]]);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("a rejected file marks partial only the datasets whose glob matches it", async () => {
  const { dir, env, outside } = await twoFolderSource();
  try {
    const state = await openSource(env);
    state.rejected.push({ path: "ledger/leak.csv", reason: "resolves outside the data directory", directory: false });
    state.rejected.push({ path: "ledger/leak.txt", reason: "resolves outside the data directory", directory: false });
    const snapshot = await collectSourceSnapshot(state, AUGUST, NOW);
    assert.deepEqual(pointsOf(snapshot, "spend"), [[1, "partial"]]);
    assert.deepEqual(pointsOf(snapshot, "other"), [[2, "complete"]]);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("a truncated listing marks every dataset partial", async () => {
  const { dir, env, outside } = await twoFolderSource();
  try {
    const state = await openSource(env);
    state.walkTruncated = true;
    const snapshot = await collectSourceSnapshot(state, AUGUST, NOW);
    assert.deepEqual(pointsOf(snapshot, "spend"), [[1, "partial"]]);
    assert.deepEqual(pointsOf(snapshot, "other"), [[2, "partial"]]);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("a rejected path that no glob can match leaves every month complete", async () => {
  const { dir, env, outside } = await twoFolderSource();
  try {
    const state = await openSource(env);
    state.rejected.push({ path: "unrelated/escape", reason: "resolves outside the data directory", directory: true });
    const snapshot = await collectSourceSnapshot(state, AUGUST, NOW);
    assert.deepEqual(pointsOf(snapshot, "spend"), [[1, "complete"]]);
    assert.deepEqual(pointsOf(snapshot, "other"), [[2, "complete"]]);
    assert.deepEqual(snapshot.notes, ["unrelated/escape: resolves outside the data directory"]);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("times with out of range components are unparseable dates", () => {
  for (const text of [
    "2026-10-01T25:99:00",
    "2026-10-01T24:00:00",
    "2026-10-01T10:60:00",
    "2026-10-01T10:00:60",
    "2026-10-01 10:75",
    "2026-10-01T25:00",
    "2026-10-01T25:99:00Z",
    "2026-10-01T10:00:00+25:00",
  ]) {
    assert.equal(parseDate(text, "ISO"), null, text);
  }
  assert.equal(parseDate("2026-10-01T23:59:59", "ISO"), "2026-10-01");
  assert.equal(parseDate("2026-10-01T00:00", "ISO"), "2026-10-01");
  assert.equal(parseDate("2026-10-01T10:15:30.250", "ISO"), "2026-10-01");
  assert.equal(parseDate("2026-10-01T23:59:59.5Z", "ISO"), "2026-10-01");
  assert.equal(parseDate("2026-10-01 10:00-03:00", "ISO", "America/Sao_Paulo"), "2026-10-01");
});

test("a row with a nonsense time is skipped and counted, never bucketed", async () => {
  const { dir, env } = await makeSource(
    { "ledger/a.csv": [HEADER, "2026-08-10T10:00:00,x,1", "2026-08-11T25:99:00,x,2"].join("\n") },
    [dataset({ dateFormat: "ISO" })]
  );
  try {
    const state = await openSource(env);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.equal(loaded.skipped.invalidDate, 1);
    assert.deepEqual(loaded.rows.map((row) => row.value), [1]);
    const snapshot = await collectSourceSnapshot(state, AUGUST, NOW);
    assert.deepEqual(pointsOf(snapshot, "spend"), [[1, "partial"]]);
  } finally {
    await removeDir(dir);
  }
});
