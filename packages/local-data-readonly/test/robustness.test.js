import { test } from "node:test";
import assert from "node:assert/strict";
import { link, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { MAX_DEPTH, MAX_FILE_BYTES, globToRegExp, loadDataset, openSource, parseDate, parseNumber } from "../src/datasets.js";
import { validateMapping } from "../src/config.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { listFiles, readRows } from "../src/tools.js";
import { NOW, dataset, makeSource, makeTempDir, removeDir, writeTree } from "./helpers.js";

const HEADER = "date,category,amount";
const MALFORMED_NOTE = (count) =>
  `dataset "ledger": ${count} rows skipped, malformed (cell count differs from the header, or a JSON item is not an object); every month marked partial`;

function monthsOf(snapshot, dimensions) {
  const found = snapshot.series.find((series) => JSON.stringify(series.dimensions) === JSON.stringify(dimensions));
  return found.points.map((point) => [point.from.slice(0, 7), point.value, point.completeness]);
}

async function snapshotOf(files, period = { from: "2026-08-01", to: "2026-10-31" }, datasets, extraEnv = {}) {
  const { dir, env } = await makeSource(files, datasets);
  try {
    return await collectSourceSnapshot(await openSource({ ...env, ...extraEnv }), period, NOW);
  } finally {
    await removeDir(dir);
  }
}

test("a csv with 300000 rows loads, sums and reads without a stack overflow", async () => {
  const lines = [HEADER];
  for (let index = 0; index < 300000; index += 1) lines.push(`2026-08-${String((index % 28) + 1).padStart(2, "0")},x,1`);
  const { dir, env } = await makeSource({ "ledger/big.csv": lines.join("\n") });
  try {
    const state = await openSource(env);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.equal(loaded.rows.length, 300000);
    const snapshot = await collectSourceSnapshot(state, { from: "2026-08-01", to: "2026-08-31" }, NOW);
    assert.deepEqual(monthsOf(snapshot, { category: "x" }), [["2026-08", 300000, "complete"]]);
    const health = await collectSourceHealth(state, NOW);
    assert.equal(health.details["ledger.rows"], 300000);
    const read = await readRows(state, { dataset: "ledger", limit: 5 });
    assert.equal(read.rowCount, 300000);
    assert.equal(read.returned, 5);
  } finally {
    await removeDir(dir);
  }
});

test("parseNumber accepts parentheses, currency prefixes and suffixes, trailing and unicode minus, spaced thousands", () => {
  const comma = [
    ["(1.234,56)", -1234.56],
    ["R$ -1.234,56", -1234.56],
    ["-R$ 1.234,56", -1234.56],
    ["R$1.234,56", 1234.56],
    ["1.234,56-", -1234.56],
    ["−1.234,56", -1234.56],
    ["US$ 1.234,56", 1234.56],
    ["$ 10,5", 10.5],
    ["10,50 €", 10.5],
    ["€ 10,50", 10.5],
    ["(R$ 1.000,00)", -1000],
    ["R$ (5,00)", -5],
    ["1 234,56", 1234.56],
    ["1 234,56", 1234.56],
    ["1 234,56", 1234.56],
    ["1 234,56", 1234.56],
    ["1.234.567,89-", -1234567.89],
  ];
  for (const [text, expected] of comma) assert.equal(parseNumber(text, ","), expected, text);
  const dot = [
    ["(1,234.56)", -1234.56],
    ["R$ -1,234.56", -1234.56],
    ["1,234.56-", -1234.56],
    ["−1,234.56", -1234.56],
    ["US$ 1,234.56", 1234.56],
    ["1,234.56 $", 1234.56],
    ["€1,234.56", 1234.56],
    ["1 234.56", 1234.56],
    ["1 234.56", 1234.56],
    ["1 234.56", 1234.56],
    ["(5)", -5],
  ];
  for (const [text, expected] of dot) assert.equal(parseNumber(text, "."), expected, text);
});

test("parseNumber still refuses values that would be guessed", () => {
  for (const text of ["10 20", "(5", "5)", "--5", "-5-", "-(5)", "R$ R$ 5", "$ 5 $", "1 23,45", "()", "-", "R$", "1.2.3"]) {
    assert.equal(parseNumber(text, ","), null, text);
  }
  assert.equal(parseNumber("(1,234.56", "."), null);
  assert.equal(parseNumber("1.234,56", "."), null);
  assert.equal(parseNumber("(5)-", "."), null);
});

test("an unparseable value marks only its own month partial and notes the count", async () => {
  const snapshot = await snapshotOf({
    "ledger/a.csv": [HEADER, "2026-08-10,x,1", "2026-09-10,x,2", "2026-09-11,x,abc", "2026-09-12,x,oops", "2026-10-10,x,4"].join("\n"),
  });
  assert.deepEqual(monthsOf(snapshot, { category: "x" }), [
    ["2026-08", 1, "complete"],
    ["2026-09", 2, "partial"],
    ["2026-10", 4, "complete"],
  ]);
  assert.ok(snapshot.notes.includes('dataset "ledger": 2 rows skipped, value is not a number; months marked partial: 2026-09 (2)'));
});

test("an unparseable date marks every month partial and keeps empty months unknown", async () => {
  const snapshot = await snapshotOf(
    { "ledger/a.csv": [HEADER, "2026-08-10,x,1", "not-a-date,x,5", "2026-10-10,x,4"].join("\n") },
    { from: "2026-07-01", to: "2026-10-31" }
  );
  assert.deepEqual(monthsOf(snapshot, { category: "x" }), [
    ["2026-07", null, "unknown"],
    ["2026-08", 1, "partial"],
    ["2026-09", null, "unknown"],
    ["2026-10", 4, "partial"],
  ]);
  assert.ok(snapshot.notes.includes('dataset "ledger": 1 rows skipped, date not in YYYY-MM-DD; every month marked partial'));
});

test("rows with the wrong number of cells are skipped, counted and mark every month partial", async () => {
  const snapshot = await snapshotOf({
    "ledger/a.csv": [HEADER, "2026-08-10,x,1", "2026-09-10,x,2,surplus", "2026-09-11,x", "2026-10-10,x,4"].join("\n"),
  });
  assert.deepEqual(monthsOf(snapshot, { category: "x" }), [
    ["2026-08", 1, "partial"],
    ["2026-09", null, "unknown"],
    ["2026-10", 4, "partial"],
  ]);
  assert.ok(snapshot.notes.includes(MALFORMED_NOTE(2)));
  const { dir, env } = await makeSource({ "ledger/a.csv": [HEADER, "2026-08-10,x,1,9"].join("\n") });
  try {
    const state = await openSource(env);
    const health = await collectSourceHealth(state, NOW);
    assert.equal(health.details["ledger.skippedRows"], 1);
  } finally {
    await removeDir(dir);
  }
});

test("a file over the size limit, a broken file and a truncated listing downgrade every month", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": [HEADER, "2026-08-10,x,1", "2026-10-10,x,4"].join("\n") });
  try {
    await writeFile(path.join(dir, "ledger", "huge.csv"), Buffer.alloc(MAX_FILE_BYTES + 1, "a"));
    const state = await openSource(env);
    const snapshot = await collectSourceSnapshot(state, { from: "2026-08-01", to: "2026-10-31" }, NOW);
    assert.deepEqual(monthsOf(snapshot, { category: "x" }), [
      ["2026-08", 1, "partial"],
      ["2026-09", null, "unknown"],
      ["2026-10", 4, "partial"],
    ]);
    assert.ok(snapshot.notes.some((note) => /huge\.csv: larger than .*; every month marked partial/.test(note)));
  } finally {
    await removeDir(dir);
  }

  const broken = await snapshotOf({
    "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n"),
    "ledger/b.csv": [HEADER, '2026-08-11,x,"open'].join("\n"),
  });
  assert.deepEqual(monthsOf(broken, { category: "x" }), [
    ["2026-08", 1, "partial"],
    ["2026-09", null, "unknown"],
    ["2026-10", null, "unknown"],
  ]);

  const second = await makeSource({ "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n") });
  try {
    const state = await openSource(second.env);
    state.walkTruncated = true;
    const snapshot = await collectSourceSnapshot(state, { from: "2026-08-01", to: "2026-08-31" }, NOW);
    assert.deepEqual(monthsOf(snapshot, { category: "x" }), [["2026-08", 1, "partial"]]);
    assert.ok(snapshot.notes.some((note) => /listing truncated/.test(note)));
    assert.ok(snapshot.notes.some((note) => /file listing is incomplete; every month marked partial/.test(note)));
  } finally {
    await removeDir(second.dir);
  }
});

test("a complete month stays complete when nothing was lost", async () => {
  const snapshot = await snapshotOf({ "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n") });
  assert.deepEqual(monthsOf(snapshot, { category: "x" })[0], ["2026-08", 1, "complete"]);
  assert.deepEqual(snapshot.notes.filter((note) => /partial/.test(note)), []);
});

test("a missing or blank dimension value becomes (none)", async () => {
  const snapshot = await snapshotOf({
    "ledger/a.csv": [HEADER, "2026-08-10,,1", "2026-08-11,   ,2", "2026-08-12,food,4"].join("\n"),
  });
  assert.deepEqual(snapshot.series.map((series) => series.dimensions.category), ["(none)", "food"]);
  assert.equal(snapshot.series[0].points[0].value, 3);
});

test("the same file reached through a symlink is listed once at its canonical path", async (t) => {
  const { dir, env } = await makeSource({ "ledger/a.csv": [HEADER, "2026-08-10,x,10"].join("\n") });
  try {
    try {
      await symlink(path.join(dir, "ledger", "a.csv"), path.join(dir, "ledger", "alias.csv"), "file");
    } catch {
      t.skip("file symlinks are not permitted here");
      return;
    }
    const state = await openSource(env);
    assert.deepEqual(state.files.map((file) => file.path).filter((file) => file.endsWith(".csv")), ["ledger/a.csv"]);
    const snapshot = await collectSourceSnapshot(state, { from: "2026-08-01", to: "2026-08-31" }, NOW);
    assert.deepEqual(monthsOf(snapshot, { category: "x" }), [["2026-08", 10, "complete"]]);
    assert.deepEqual(snapshot.notes, []);
    const health = await collectSourceHealth(state, NOW);
    assert.equal(health.details["ledger.aliasedFiles"], 0);
    assert.equal(health.problems.some((problem) => /possible duplicate export/.test(problem)), false);
  } finally {
    await removeDir(dir);
  }
});

test("the same file reached through a hard link is counted once", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": [HEADER, "2026-08-10,x,10"].join("\n") });
  try {
    await link(path.join(dir, "ledger", "a.csv"), path.join(dir, "ledger", "b.csv"));
    const state = await openSource(env);
    assert.equal(state.files.length, 2);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.equal(loaded.rows.length, 1);
    assert.equal(loaded.files.length, 1);
    assert.deepEqual(loaded.aliases, [{ path: "ledger/b.csv", sameAs: "ledger/a.csv" }]);
    const snapshot = await collectSourceSnapshot(state, { from: "2026-08-01", to: "2026-08-31" }, NOW);
    assert.deepEqual(monthsOf(snapshot, { category: "x" }), [["2026-08", 10, "complete"]]);
  } finally {
    await removeDir(dir);
  }
});

test("identical copies with different identity are kept and reported as a possible duplicate export", async () => {
  const body = [HEADER, "2026-08-10,x,10"].join("\n");
  const { dir, env } = await makeSource({ "ledger/a.csv": body, "ledger/copy.csv": body });
  try {
    const state = await openSource(env);
    const snapshot = await collectSourceSnapshot(state, { from: "2026-08-01", to: "2026-08-31" }, NOW);
    assert.deepEqual(monthsOf(snapshot, { category: "x" }), [["2026-08", 20, "complete"]]);
    const message = 'dataset "ledger": possible duplicate export: ledger/copy.csv has the same content as ledger/a.csv';
    assert.ok(snapshot.notes.includes(message));
    const health = await collectSourceHealth(state, NOW);
    assert.ok(health.problems.includes(message));
    assert.equal(health.ok, false);
    assert.equal(health.details["ledger.possibleDuplicates"], 1);
  } finally {
    await removeDir(dir);
  }
});

test("a file matched by two datasets is read by each of them", async () => {
  const { dir, env } = await makeSource(
    { "ledger/a.csv": [HEADER, "2026-08-10,x,10"].join("\n") },
    [dataset(), dataset({ name: "again", metric: "again" })]
  );
  try {
    const state = await openSource(env);
    const snapshot = await collectSourceSnapshot(state, { from: "2026-08-01", to: "2026-08-31" }, NOW);
    assert.deepEqual(snapshot.series.map((series) => series.points[0].value), [10, 10]);
  } finally {
    await removeDir(dir);
  }
});

test("a date with an offset is bucketed by LOCAL_DATA_TIMEZONE, date-only and naive values are unchanged", async () => {
  const files = {
    "ledger/a.csv": [
      HEADER,
      "2026-10-01T01:00:00Z,x,1",
      "2026-10-31T23:30:00-03:00,x,2",
      "2026-11-01T02:30:00Z,x,4",
      "2026-10-15,x,8",
      "2026-10-31T23:30:00,x,16",
      "2026-11-01 00:30:00+0000,x,32",
    ].join("\n"),
  };
  const iso = [dataset({ dateFormat: "ISO" })];
  const period = { from: "2026-09-01", to: "2026-10-31" };
  const utc = await snapshotOf(files, period, iso);
  assert.deepEqual(monthsOf(utc, { category: "x" }), [
    ["2026-09", null, "unknown"],
    ["2026-10", 25, "complete"],
  ]);
  const zoned = await snapshotOf(files, period, iso, { LOCAL_DATA_TIMEZONE: "America/Sao_Paulo" });
  assert.deepEqual(monthsOf(zoned, { category: "x" }), [
    ["2026-09", 1, "complete"],
    ["2026-10", 62, "complete"],
  ]);
});

test("timezone conversion at month boundaries", () => {
  const zone = "America/Sao_Paulo";
  assert.equal(parseDate("2026-11-01T02:59:59Z", "ISO", zone), "2026-10-31");
  assert.equal(parseDate("2026-11-01T03:00:00Z", "ISO", zone), "2026-11-01");
  assert.equal(parseDate("2026-10-31T23:59:59-03:00", "ISO", zone), "2026-10-31");
  assert.equal(parseDate("2026-10-31T23:59:59-03:00", "ISO"), "2026-11-01");
  assert.equal(parseDate("2026-10-31T23:59:59-0300", "ISO"), "2026-11-01");
  assert.equal(parseDate("2026-10-31 23:59-03:00", "ISO"), "2026-11-01");
  assert.equal(parseDate("2026-01-01T00:30:00Z", "ISO", zone), "2025-12-31");
  assert.equal(parseDate("2026-11-01T00:30:00+05:00", "ISO", "UTC"), "2026-10-31");
  assert.equal(parseDate("2026-11-01", "ISO", zone), "2026-11-01");
  assert.equal(parseDate("2026-11-01T00:30:00", "ISO", zone), "2026-11-01");
  assert.equal(parseDate("2026-11-01", "YYYY-MM-DD", zone), "2026-11-01");
  assert.equal(parseDate("2026-11-01T25:00:00Z", "ISO", zone), null);
});

test("LOCAL_DATA_TIMEZONE must be a valid IANA zone and defaults to UTC", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n") });
  try {
    const plain = await openSource(env);
    assert.equal(plain.timeZone, "UTC");
    assert.deepEqual(plain.problems, []);
    const blank = await openSource({ ...env, LOCAL_DATA_TIMEZONE: "  " });
    assert.equal(blank.timeZone, "UTC");
    const zoned = await openSource({ ...env, LOCAL_DATA_TIMEZONE: "America/Sao_Paulo" });
    assert.equal(zoned.timeZone, "America/Sao_Paulo");
    const health = await collectSourceHealth(zoned, NOW);
    assert.equal(health.details.timeZone, "America/Sao_Paulo");
    const bad = await openSource({ ...env, LOCAL_DATA_TIMEZONE: "Mars/Olympus" });
    assert.deepEqual(bad.problems, ["LOCAL_DATA_TIMEZONE is not a valid IANA time zone: Mars/Olympus"]);
    assert.equal(bad.timeZone, "UTC");
    await assert.rejects(
      () => collectSourceSnapshot(bad, { from: "2026-08-01", to: "2026-08-31" }, NOW),
      /LOCAL_DATA_TIMEZONE is not a valid IANA time zone/
    );
    const first = await collectSourceSnapshot(plain, { from: "2026-08-01", to: "2026-08-31" }, NOW);
    const second = await collectSourceSnapshot(zoned, { from: "2026-08-01", to: "2026-08-31" }, NOW);
    assert.notEqual(first.revision, second.revision);
  } finally {
    await removeDir(dir);
  }
});

test("globToRegExp expands brace alternatives that contain wildcards", () => {
  const match = (glob, text) => globToRegExp(glob).test(text);
  assert.equal(match("{a*,b}.csv", "abc.csv"), true);
  assert.equal(match("{a*,b}.csv", "b.csv"), true);
  assert.equal(match("{a*,b}.csv", "c.csv"), false);
  assert.equal(match("{x?,z}.csv", "x.csv"), false);
  assert.equal(match("{x?,z}.csv", "xy.csv"), true);
  assert.equal(match("{x?,z}.csv", "z.csv"), true);
  assert.equal(match("{*a,b}.csv", "qa.csv"), true);
  assert.equal(match("{*a,b}.csv", "q/a.csv"), false);
  assert.equal(match("{**,b}.csv", "q/a.csv"), false);
  assert.equal(match("data/{2025,2026}/*.csv", "data/2026/x.csv"), true);
  assert.equal(match("data/{2025,2026}/*.csv", "data/2024/x.csv"), false);
  assert.equal(match("{,x}a.csv", "a.csv"), true);
  assert.equal(match("{,x}a.csv", "xa.csv"), true);
  assert.equal(match("{a}.csv", "a.csv"), true);
  assert.equal(match("{a|b,c}.csv", "a|b.csv"), true);
  assert.equal(match("{a|b,c}.csv", "a.csv"), false);
  assert.equal(match("{a/b,c}.csv", "{a/b,c}.csv"), true);
  assert.equal(match("a}.csv", "a}.csv"), true);
});

test("validateMapping rejects braces with a slash, nested or unbalanced braces", () => {
  const errorsFor = (files) => validateMapping({ datasets: [dataset({ files })] }).errors.join("\n");
  assert.match(errorsFor("data/{a/b,c}.csv"), /files: an alternative inside braces cannot contain "\/"/);
  assert.match(errorsFor("data/{a{b,c},d}.csv"), /files: nested braces are not supported/);
  assert.match(errorsFor("data/{a,b.csv"), /files: unclosed "\{"/);
  assert.match(errorsFor("data/a,b}.csv"), /files: unmatched "\}"/);
  assert.equal(errorsFor("data/{a*,b?}.csv"), "");
  assert.equal(errorsFor("data/{csv,json}/**/*.csv"), "");
});

test("brace globs select the right files end to end", async () => {
  const rowOf = (amount) => [HEADER, `2026-08-10,x,${amount}`].join("\n");
  const { dir, env } = await makeSource(
    { "ledger/abc.csv": rowOf(1), "ledger/b.csv": rowOf(2), "ledger/xy.csv": rowOf(4), "ledger/x.csv": rowOf(8) },
    [dataset({ files: "ledger/{a*,b,x?}.csv" })]
  );
  try {
    const state = await openSource(env);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.deepEqual(loaded.files.map((file) => file.path), ["ledger/abc.csv", "ledger/b.csv", "ledger/xy.csv"]);
    assert.deepEqual(loaded.rows.map((row) => row.value), [1, 2, 4]);
  } finally {
    await removeDir(dir);
  }
});

test("folders deeper than the limit, rejected paths and a truncated listing are reported in health and snapshot", async () => {
  const dir = await makeTempDir();
  const outside = await makeTempDir("ldr-outside-");
  try {
    const deep = Array.from({ length: MAX_DEPTH + 1 }, (_, index) => `d${index}`).join("/");
    await writeTree(dir, {
      "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n"),
      [`${deep}/hidden.csv`]: [HEADER, "2026-08-11,x,100"].join("\n"),
      "local-data.config.json": JSON.stringify({ datasets: [dataset({ files: "**/*.csv" })] }),
    });
    await writeTree(outside, { "secret.csv": "x" });
    await symlink(outside, path.join(dir, "escape"), "junction");
    const state = await openSource({ LOCAL_DATA_DIR: dir });
    assert.equal(state.depthSkipped.length, 1);
    const folder = `d0/d1/d2/d3/d4/d5/d6/d7/d8`;
    assert.deepEqual(state.depthSkipped, [folder]);
    const health = await collectSourceHealth(state, NOW);
    assert.ok(health.problems.includes(`(unsafe path): folder not read, deeper than ${MAX_DEPTH} levels`));
    assert.ok(health.problems.includes("escape: resolves outside the data directory"));
    assert.equal(health.details.unreadFolders, 1);
    assert.equal(health.ok, false);
    const snapshot = await collectSourceSnapshot(state, { from: "2026-08-01", to: "2026-08-31" }, NOW);
    assert.ok(snapshot.notes.includes(`(unsafe path): folder not read, deeper than ${MAX_DEPTH} levels`));
    assert.ok(snapshot.notes.includes("escape: resolves outside the data directory"));
    assert.deepEqual(monthsOf(snapshot, { category: "x" }), [["2026-08", 1, "partial"]]);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("a long list of unread folders is capped in the report", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n") });
  try {
    const state = await openSource(env);
    state.depthSkipped = Array.from({ length: 25 }, (_, index) => `deep${index}`);
    const health = await collectSourceHealth(state, NOW);
    assert.equal(health.problems.filter((problem) => /folder not read/.test(problem)).length, 20);
    assert.ok(health.problems.includes(`5 more folders not read, deeper than ${MAX_DEPTH} levels`));
  } finally {
    await removeDir(dir);
  }
});

test("list_files exposes the folders that were not read", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": [HEADER, "2026-08-10,x,1"].join("\n") });
  try {
    const state = await openSource(env);
    state.depthSkipped = ["too/deep"];
    const listed = await listFiles(state);
    assert.deepEqual(listed.foldersNotRead, ["too/deep"]);
  } finally {
    await removeDir(dir);
  }
});
