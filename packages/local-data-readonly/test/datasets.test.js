import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  MAX_DEPTH,
  MAX_FILES,
  MAX_FILE_BYTES,
  datasetsOf,
  globToRegExp,
  isDataFile,
  isInside,
  loadDataset,
  matchFiles,
  openSource,
  parseDate,
  parseDateInput,
  parseNumber,
  resolveInside,
} from "../src/datasets.js";
import { validateMapping } from "../src/config.js";
import { LEDGER_CSV, dataset, makeSource, makeTempDir, removeDir, writeTree } from "./helpers.js";

function mappingOf(...datasets) {
  const { mapping, errors } = validateMapping({ datasets });
  assert.deepEqual(errors, []);
  return mapping;
}

async function linkDirectory(target, linkPath) {
  await symlink(target, linkPath, "junction");
}

test("parseDate reads the three formats and rejects impossible dates", () => {
  assert.equal(parseDate("2026-02-28", "YYYY-MM-DD"), "2026-02-28");
  assert.equal(parseDate(" 2026-02-28 ", "YYYY-MM-DD"), "2026-02-28");
  assert.equal(parseDate("2026-02-30", "YYYY-MM-DD"), null);
  assert.equal(parseDate("28/02/2026", "YYYY-MM-DD"), null);
  assert.equal(parseDate("05/11/2026", "DD/MM/YYYY"), "2026-11-05");
  assert.equal(parseDate("5/1/2026", "DD/MM/YYYY"), "2026-01-05");
  assert.equal(parseDate("31/04/2026", "DD/MM/YYYY"), null);
  assert.equal(parseDate("2026-11-05", "DD/MM/YYYY"), null);
  assert.equal(parseDate("2026-11-05", "ISO"), "2026-11-05");
  assert.equal(parseDate("2026-11-05T10:20:30", "ISO"), "2026-11-05");
  assert.equal(parseDate("2026-11-05 10:20", "ISO"), "2026-11-05");
  assert.equal(parseDate("2026-11-05T23:30:00-03:00", "ISO"), "2026-11-06");
  assert.equal(parseDate("2026-11-05T10:20:30.123Z", "ISO"), "2026-11-05");
  assert.equal(parseDate("2026-13-05T10:20:30Z", "ISO"), null);
  assert.equal(parseDate("yesterday", "ISO"), null);
  assert.equal(parseDate(20261105, "ISO"), null);
  assert.equal(parseDate(undefined, "YYYY-MM-DD"), null);
  assert.equal(parseDateInput("2026-11-18"), "2026-11-18");
});

test("parseNumber reads dot and comma decimals, thousands, signs and currency prefixes", () => {
  assert.equal(parseNumber("10.50", "."), 10.5);
  assert.equal(parseNumber("1,234.56", "."), 1234.56);
  assert.equal(parseNumber("-1,234,567.8", "."), -1234567.8);
  assert.equal(parseNumber("10", "."), 10);
  assert.equal(parseNumber(".5", "."), 0.5);
  assert.equal(parseNumber("10,50", ","), 10.5);
  assert.equal(parseNumber("1.234,56", ","), 1234.56);
  assert.equal(parseNumber("-R$ 1.234,56", ","), -1234.56);
  assert.equal(parseNumber("+ $ 3.5", "."), 3.5);
  assert.equal(parseNumber(",5", ","), 0.5);
  assert.equal(parseNumber(12.5, ","), 12.5);
});

test("parseNumber refuses ambiguous or malformed input", () => {
  assert.equal(parseNumber("1.234,56", "."), null);
  assert.equal(parseNumber("10,50", "."), null);
  assert.equal(parseNumber("10.50", ","), null);
  assert.equal(parseNumber("abc", "."), null);
  assert.equal(parseNumber("", "."), null);
  assert.equal(parseNumber("1e5", "."), null);
  assert.equal(parseNumber(Number.NaN, "."), null);
  assert.equal(parseNumber(Infinity, "."), null);
  assert.equal(parseNumber(null, "."), null);
  assert.equal(parseNumber({}, "."), null);
  assert.equal(parseNumber("9".repeat(400), "."), null);
});

test("globToRegExp supports star, double star, question mark and braces", () => {
  const match = (glob, text) => globToRegExp(glob).test(text);
  assert.equal(match("ledger/*.csv", "ledger/a.csv"), true);
  assert.equal(match("ledger/*.csv", "ledger/sub/a.csv"), false);
  assert.equal(match("ledger/**/*.csv", "ledger/sub/deep/a.csv"), true);
  assert.equal(match("ledger/**/*.csv", "ledger/a.csv"), true);
  assert.equal(match("ledger/**", "ledger/sub/a.csv"), true);
  assert.equal(match("a?.csv", "ab.csv"), true);
  assert.equal(match("a?.csv", "a/.csv"), false);
  assert.equal(match("data.{csv,json}", "data.json"), true);
  assert.equal(match("data.{csv,json}", "data.xml"), false);
  assert.equal(match("data.{csv", "data.{csv"), true);
  assert.equal(match("a+b(1).csv", "a+b(1).csv"), true);
  assert.equal(match("*.CSV", "x.csv"), true);
});

test("isInside and resolveInside decide containment", async () => {
  const dir = await makeTempDir();
  try {
    await writeTree(dir, { "a/b.csv": "x", "..hidden": "x" });
    assert.equal(isInside(dir, dir), true);
    assert.equal(isInside(dir, path.join(dir, "a", "b.csv")), true);
    assert.equal(isInside(dir, path.join(dir, "..hidden")), true);
    assert.equal(isInside(dir, path.dirname(dir)), false);
    assert.equal(isInside(dir, path.join(dir, "..", "other")), false);
    assert.equal(await resolveInside(dir, "a/b.csv"), path.join(dir, "a", "b.csv"));
    await assert.rejects(() => resolveInside(dir, "../outside.csv"), /escapes the data directory/);
    await assert.rejects(() => resolveInside(dir, "a/../../outside.csv"), /escapes the data directory/);
    await assert.rejects(() => resolveInside(dir, path.join(dir, "a", "b.csv")), /must be relative/);
    await assert.rejects(() => resolveInside(dir, "C:/Windows/win.ini"), /must be relative/);
    await assert.rejects(() => resolveInside(dir, ""), /invalid path/);
    await assert.rejects(() => resolveInside(dir, "a\0b"), /invalid path/);
    await assert.rejects(() => resolveInside(dir, 5), /invalid path/);
    await assert.rejects(() => resolveInside(dir, "missing.csv"), { code: "ENOENT" });
  } finally {
    await removeDir(dir);
  }
});

test("openSource rejects a directory junction that points outside LOCAL_DATA_DIR", async () => {
  const outside = await makeTempDir("ldr-outside-");
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV });
  try {
    await writeTree(outside, { "secret.csv": "date,category,amount\n2026-01-01,x,999" });
    await linkDirectory(outside, path.join(dir, "ledger", "escape"));
    const state = await openSource(env);
    assert.deepEqual(state.problems, []);
    assert.deepEqual(state.files.map((file) => file.path), ["ledger/a.csv"]);
    assert.equal(state.rejected.length, 1);
    assert.equal(state.rejected[0].path, "ledger/escape");
    assert.match(state.rejected[0].reason, /outside the data directory/);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.equal(loaded.rows.some((row) => row.value === 999), false);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("openSource rejects a file symlink that points outside LOCAL_DATA_DIR", async (t) => {
  const outside = await makeTempDir("ldr-outside-");
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV });
  try {
    await writeTree(outside, { "secret.csv": "date,category,amount\n2026-01-01,x,999" });
    try {
      await symlink(path.join(outside, "secret.csv"), path.join(dir, "ledger", "link.csv"), "file");
    } catch {
      t.skip("file symlinks are not permitted here");
      return;
    }
    const state = await openSource(env);
    assert.deepEqual(state.files.map((file) => file.path), ["ledger/a.csv"]);
    assert.equal(state.rejected[0].path, "ledger/link.csv");
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("openSource follows a link that stays inside, lists the target once and survives link cycles", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV, "real/b.csv": "x" });
  try {
    await linkDirectory(path.join(dir, "real"), path.join(dir, "alias"));
    await linkDirectory(dir, path.join(dir, "real", "loop"));
    const state = await openSource(env);
    assert.deepEqual(state.rejected, []);
    const paths = state.files.map((file) => file.path);
    assert.ok(paths.includes("ledger/a.csv"));
    assert.equal(paths.filter((entry) => entry.endsWith("b.csv")).length, 1);
  } finally {
    await removeDir(dir);
  }
});

test("openSource reports a missing, unset or non directory LOCAL_DATA_DIR", async () => {
  const unset = await openSource({});
  assert.deepEqual(unset.problems, ["LOCAL_DATA_DIR is not set"]);
  assert.equal(unset.dir, null);
  assert.equal((await openSource({ LOCAL_DATA_DIR: "   " })).dir, null);
  const dir = await makeTempDir();
  try {
    const missing = await openSource({ LOCAL_DATA_DIR: path.join(dir, "nope") });
    assert.match(missing.problems[0], /does not exist or is not a readable directory/);
    await writeFile(path.join(dir, "file.txt"), "x");
    const notDirectory = await openSource({ LOCAL_DATA_DIR: path.join(dir, "file.txt") });
    assert.match(notDirectory.problems[0], /does not exist or is not a readable directory/);
  } finally {
    await removeDir(dir);
  }
});

test("openSource reports a missing, malformed or invalid mapping and still lists files", async () => {
  const dir = await makeTempDir();
  try {
    await writeTree(dir, { "a.csv": "x" });
    const missing = await openSource({ LOCAL_DATA_DIR: dir });
    assert.match(missing.problems[0], /mapping file not found/);
    assert.deepEqual(missing.files.map((file) => file.path), ["a.csv"]);

    await writeTree(dir, { "local-data.config.json": "{ nope" });
    const malformed = await openSource({ LOCAL_DATA_DIR: dir });
    assert.match(malformed.problems[0], /mapping file is not valid JSON/);
    assert.equal(malformed.mapping, null);

    await writeTree(dir, { "local-data.config.json": JSON.stringify({ datasets: [{ name: "x" }] }) });
    const invalid = await openSource({ LOCAL_DATA_DIR: dir });
    assert.ok(invalid.problems.length > 1);
    assert.ok(invalid.problems.every((problem) => problem.startsWith("mapping: ")));
    assert.equal(invalid.mapping, null);
  } finally {
    await removeDir(dir);
  }
});

test("openSource reads LOCAL_DATA_CONFIG relative to the directory or absolute, and excludes the default config from the files", async () => {
  const dir = await makeTempDir();
  const elsewhere = await makeTempDir("ldr-config-");
  try {
    const config = JSON.stringify({ datasets: [dataset({ files: "*.csv" })] });
    await writeTree(dir, { "a.csv": "x", "conf/mapping.json": config });
    await writeTree(elsewhere, { "mapping.json": config });
    const relative = await openSource({ LOCAL_DATA_DIR: dir, LOCAL_DATA_CONFIG: "conf/mapping.json" });
    assert.deepEqual(relative.problems, []);
    assert.equal(relative.configPath, path.join(dir, "conf", "mapping.json"));
    assert.deepEqual(relative.files.map((file) => file.path), ["a.csv"]);
    const absolute = await openSource({ LOCAL_DATA_DIR: dir, LOCAL_DATA_CONFIG: path.join(elsewhere, "mapping.json") });
    assert.deepEqual(absolute.problems, []);
    assert.deepEqual(absolute.files.map((file) => file.path), ["a.csv", "conf/mapping.json"]);
    const missing = await openSource({ LOCAL_DATA_DIR: dir, LOCAL_DATA_CONFIG: "nope.json" });
    assert.match(missing.problems[0], /mapping file not found/);
    await writeTree(dir, { "local-data.config.json": config });
    const defaulted = await openSource({ LOCAL_DATA_DIR: dir });
    assert.equal(defaulted.files.some((file) => file.path === "local-data.config.json"), false);
  } finally {
    await removeDir(dir);
    await removeDir(elsewhere);
  }
});

test("openSource rejects a default mapping file that is a link leaving the directory", async (t) => {
  const outside = await makeTempDir("ldr-outside-");
  const dir = await makeTempDir();
  try {
    await writeTree(outside, { "evil.json": JSON.stringify({ datasets: [dataset()] }) });
    try {
      await symlink(path.join(outside, "evil.json"), path.join(dir, "local-data.config.json"), "file");
    } catch {
      t.skip("file symlinks are not permitted here");
      return;
    }
    const state = await openSource({ LOCAL_DATA_DIR: dir });
    assert.match(state.problems[0], /mapping file rejected: path escapes the data directory/);
    assert.equal(state.mapping, null);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("openSource skips .git and node_modules, caps depth and the number of files", async () => {
  const dir = await makeTempDir();
  try {
    await writeTree(dir, { ".git/x.csv": "x", "node_modules/y.csv": "x", "ok.csv": "x" });
    const deep = Array.from({ length: MAX_DEPTH + 3 }, (_, index) => `d${index}`).join("/");
    await writeTree(dir, { [`${deep}/deep.csv`]: "x" });
    await writeTree(dir, { "local-data.config.json": JSON.stringify({ datasets: [dataset()] }) });
    const state = await openSource({ LOCAL_DATA_DIR: dir });
    const paths = state.files.map((file) => file.path);
    assert.deepEqual(paths, ["ok.csv"]);
  } finally {
    await removeDir(dir);
  }

  const crowded = await makeTempDir();
  try {
    await mkdir(path.join(crowded, "many"));
    const writes = [];
    for (let index = 0; index < MAX_FILES + 5; index += 1) {
      writes.push(writeFile(path.join(crowded, "many", `f${String(index).padStart(5, "0")}.csv`), "x"));
    }
    await Promise.all(writes);
    const state = await openSource({ LOCAL_DATA_DIR: crowded });
    assert.equal(state.files.length, MAX_FILES);
    assert.equal(state.walkTruncated, true);
  } finally {
    await removeDir(crowded);
  }
});

test("matchFiles, datasetsOf and isDataFile classify files", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": "x", "ledger/b.txt": "x", "other.JSON": "x" });
  try {
    const state = await openSource(env);
    assert.deepEqual(matchFiles(state, state.mapping.datasets[0]).map((file) => file.path), ["ledger/a.csv"]);
    assert.deepEqual(datasetsOf(state, { path: "ledger/a.csv" }), ["ledger"]);
    assert.deepEqual(datasetsOf(state, { path: "other.JSON" }), []);
    assert.deepEqual(datasetsOf({ mapping: null }, { path: "a.csv" }), []);
    assert.equal(isDataFile({ path: "other.JSON" }), true);
    assert.equal(isDataFile({ path: "ledger/b.txt" }), false);
  } finally {
    await removeDir(dir);
  }
});

test("loadDataset parses csv with quotes, BOM, semicolons, comma decimals and filters", async () => {
  const csv = [
    "\uFEFFData;Categoria;Tipo;Valor",
    '05/11/2026;"Mercado; feira";saida;"1.234,50"',
    "06/11/2026;Aluguel;saida;900,00",
    "07/11/2026;Salario;entrada;5.000,00",
    "31/02/2026;Aluguel;saida;1,00",
    "08/11/2026;Aluguel;saida;abc",
  ].join("\r\n");
  const { dir, env } = await makeSource({ "br/mes.csv": csv }, [
    dataset({
      name: "br",
      files: "br/*.csv",
      decimal: ",",
      dateField: "Data",
      dateFormat: "DD/MM/YYYY",
      valueField: "Valor",
      dimensions: ["Categoria"],
      filters: [{ field: "Tipo", equals: "saida" }],
    }),
  ]);
  try {
    const state = await openSource(env);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.deepEqual(loaded.problems, []);
    assert.deepEqual(loaded.skipped, { invalidDate: 1, invalidValue: 1, malformed: 0 });
    assert.deepEqual(
      loaded.rows.map((row) => [row.date, row.value, row.dimensions.Categoria]),
      [
        ["2026-11-05", 1234.5, "Mercado; feira"],
        ["2026-11-06", 900, "Aluguel"],
      ]
    );
    assert.equal(loaded.files[0].hash.length, 64);
  } finally {
    await removeDir(dir);
  }
});

test("loadDataset reads json arrays, ignores non objects and filters with notEquals", async () => {
  const json = JSON.stringify([
    { when: "2026-10-01T08:00:00Z", total: 10, area: "a", state: "ok" },
    { when: "2026-10-02", total: "2.5", area: "b", state: "void" },
    { when: "2026-10-03", total: 7, area: null, state: "ok" },
    { when: 20261004, total: 1, area: "a", state: "ok" },
    "noise",
    [1, 2],
    null,
  ]);
  const { dir, env } = await makeSource({ "events/e.json": json }, [
    dataset({
      name: "events",
      files: "events/*.json",
      format: "json",
      dateField: "when",
      dateFormat: "ISO",
      valueField: "total",
      dimensions: ["area"],
      filters: [{ field: "state", notEquals: "void" }],
      metric: "events",
    }),
  ]);
  try {
    const state = await openSource(env);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.deepEqual(loaded.problems, []);
    assert.deepEqual(loaded.rows.map((row) => [row.date, row.value, row.dimensions.area]), [
      ["2026-10-01", 10, "a"],
      ["2026-10-03", 7, "(none)"],
    ]);
    assert.equal(loaded.skipped.invalidDate, 1);
  } finally {
    await removeDir(dir);
  }
});

test("loadDataset falls back to latin1 for files that are not valid utf-8", async () => {
  const dir = await makeTempDir();
  try {
    const header = "date,category,amount\n";
    await writeFile(path.join(dir, "a.csv"), Buffer.concat([Buffer.from(header), Buffer.from("2026-01-01,caf", "latin1"), Buffer.from([0xe9]), Buffer.from(",3\n")]));
    await writeTree(dir, { "local-data.config.json": JSON.stringify({ datasets: [dataset({ files: "*.csv" })] }) });
    const state = await openSource({ LOCAL_DATA_DIR: dir });
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.equal(loaded.rows[0].dimensions.category, "caf\u00e9");
  } finally {
    await removeDir(dir);
  }
});

test("loadDataset reports parse errors, missing fields, non array json and oversized files, and keeps good files", async () => {
  const { dir, env } = await makeSource(
    {
      "ledger/good.csv": LEDGER_CSV,
      "ledger/broken.csv": 'date,category,amount\n2026-01-01,"open,1',
      "ledger/nofield.csv": "date,amount\n2026-01-01,1",
      "ledger/empty.csv": "",
    },
    [dataset(), dataset({ name: "docs", files: "docs/*.json", format: "json", metric: "docs" })]
  );
  try {
    await writeTree(dir, { "docs/object.json": "{}", "docs/bad.json": "{ nope" });
    await writeFile(path.join(dir, "ledger", "huge.csv"), Buffer.alloc(MAX_FILE_BYTES + 1, "a"));
    const state = await openSource(env);
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    const text = loaded.problems.join("\n");
    assert.match(text, /ledger\/broken\.csv: cannot be parsed: unterminated quoted field/);
    assert.match(text, /ledger\/nofield\.csv: missing field\(s\) category/);
    assert.match(text, /ledger\/huge\.csv: larger than/);
    assert.match(text, /ledger\/empty\.csv: missing field\(s\) date, amount, category/);
    assert.equal(loaded.rows.length, 7);
    assert.equal(loaded.matched, 5);
    const docs = await loadDataset(state, state.mapping.datasets[1]);
    assert.match(docs.problems.join("\n"), /object\.json: cannot be parsed: JSON file must contain an array/);
    assert.match(docs.problems.join("\n"), /bad\.json: cannot be parsed/);
  } finally {
    await removeDir(dir);
  }
});

test("loadDataset reports a file that disappeared after listing", async () => {
  const { dir, env } = await makeSource({ "ledger/a.csv": LEDGER_CSV });
  try {
    const state = await openSource(env);
    await removeDir(path.join(dir, "ledger"));
    const loaded = await loadDataset(state, state.mapping.datasets[0]);
    assert.match(loaded.problems[0], /ledger\/a\.csv: cannot be read/);
    assert.deepEqual(loaded.files, []);
  } finally {
    await removeDir(dir);
  }
});

test("loadDataset orders rows by date, file and row", async () => {
  const { dir, env } = await makeSource({
    "ledger/b.csv": "date,category,amount\n2026-01-02,x,1\n2026-01-01,x,2",
    "ledger/a.csv": "date,category,amount\n2026-01-02,x,3",
  });
  try {
    const state = await openSource(env);
    const loaded = await loadDataset(state, mappingOf(dataset()).datasets[0]);
    assert.deepEqual(loaded.rows.map((row) => `${row.date}:${row.file}:${row.row}`), [
      "2026-01-01:ledger/b.csv:2",
      "2026-01-02:ledger/a.csv:1",
      "2026-01-02:ledger/b.csv:1",
    ]);
  } finally {
    await removeDir(dir);
  }
});
