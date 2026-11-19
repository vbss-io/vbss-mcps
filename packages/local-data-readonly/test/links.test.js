import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { couldMatchPath, loadDataset, openSource } from "../src/datasets.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { listFiles } from "../src/tools.js";
import { NOW, dataset, makeSource, makeTempDir, removeDir, writeTree } from "./helpers.js";

const HEADER = "date,category,amount";
const LINK_NOTE = "link not followed (target is read at its real path)";
const OCTOBER = { from: "2026-10-01", to: "2026-10-31" };
const BANK = dataset({ files: "bank/**/*.csv" });

function bankFiles() {
  return {
    "bank/checking-oct.csv": [HEADER, "2026-10-05,m,100"].join("\n"),
    "bank/cards/card-oct.csv": [HEADER, "2026-10-10,m,900"].join("\n"),
  };
}

async function linkDirectory(target, linkPath) {
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(target, linkPath, "junction");
}

function octoberOf(snapshot) {
  return snapshot.series.flatMap((series) => series.points.map((point) => [point.value, point.completeness]));
}

async function expectOctober(env, expected) {
  const state = await openSource(env);
  const snapshot = await collectSourceSnapshot(state, OCTOBER, NOW);
  assert.deepEqual(octoberOf(snapshot), [expected]);
  assert.deepEqual(snapshot.notes, []);
  const health = await collectSourceHealth(state, NOW);
  assert.deepEqual(health.problems, []);
  assert.equal(health.ok, true);
  return state;
}

function csvPaths(state) {
  return state.files.map((file) => file.path).filter((file) => file.endsWith(".csv")).sort();
}

test("a directory link that sorts before the real folder does not hide it", async () => {
  const { dir, env } = await makeSource(bankFiles(), [BANK]);
  try {
    await linkDirectory(path.join(dir, "bank", "cards"), path.join(dir, "_shortcuts", "cards"));
    const state = await expectOctober(env, [1000, "complete"]);
    assert.deepEqual(csvPaths(state), ["bank/cards/card-oct.csv", "bank/checking-oct.csv"]);
    assert.deepEqual(state.rejected, []);
    const listed = await listFiles(state);
    assert.deepEqual(listed.foldersNotRead, [`_shortcuts/cards: ${LINK_NOTE}`]);
    assert.deepEqual(listed.rejected, []);
  } finally {
    await removeDir(dir);
  }
});

test("a directory link that sorts after the real folder is not read twice", async () => {
  const { dir, env } = await makeSource(bankFiles(), [BANK]);
  try {
    await linkDirectory(path.join(dir, "bank", "cards"), path.join(dir, "zz-shortcuts", "cards"));
    const state = await expectOctober(env, [1000, "complete"]);
    assert.deepEqual((await listFiles(state)).foldersNotRead, [`zz-shortcuts/cards: ${LINK_NOTE}`]);
  } finally {
    await removeDir(dir);
  }
});

test("a directory link inside the glob folder is reported and its target is counted once", async () => {
  const { dir, env } = await makeSource(bankFiles(), [BANK]);
  try {
    await linkDirectory(path.join(dir, "bank", "cards"), path.join(dir, "bank", "aaa-cards"));
    const state = await expectOctober(env, [1000, "complete"]);
    assert.deepEqual((await listFiles(state)).foldersNotRead, [`bank/aaa-cards: ${LINK_NOTE}`]);
  } finally {
    await removeDir(dir);
  }
});

test("nested links are never followed and every folder is read at its real path", async () => {
  const { dir, env } = await makeSource(
    {
      "bank/a/x.csv": [HEADER, "2026-10-01,m,1"].join("\n"),
      "bank/b/y.csv": [HEADER, "2026-10-02,m,2"].join("\n"),
    },
    [BANK]
  );
  try {
    await linkDirectory(path.join(dir, "bank", "b"), path.join(dir, "bank", "a", "to-b"));
    await linkDirectory(path.join(dir, "bank", "a"), path.join(dir, "shortcuts", "a"));
    await linkDirectory(path.join(dir, "shortcuts"), path.join(dir, "bank", "b", "loop"));
    const state = await expectOctober(env, [3, "complete"]);
    assert.deepEqual((await listFiles(state)).foldersNotRead, [
      `bank/a/to-b: ${LINK_NOTE}`,
      `bank/b/loop: ${LINK_NOTE}`,
      `shortcuts/a: ${LINK_NOTE}`,
    ]);
  } finally {
    await removeDir(dir);
  }
});

test("a chain of directory links resolves to the real folder and is not followed", async () => {
  const { dir, env } = await makeSource(bankFiles(), [BANK]);
  try {
    await linkDirectory(path.join(dir, "bank", "cards"), path.join(dir, "hop", "two"));
    await linkDirectory(path.join(dir, "hop", "two"), path.join(dir, "hop", "one"));
    const state = await expectOctober(env, [1000, "complete"]);
    assert.deepEqual((await listFiles(state)).foldersNotRead, [`hop/one: ${LINK_NOTE}`, `hop/two: ${LINK_NOTE}`]);
  } finally {
    await removeDir(dir);
  }
});

test("a directory link to the data directory itself is reported, not followed", async () => {
  const { dir, env } = await makeSource(bankFiles(), [BANK]);
  try {
    await linkDirectory(dir, path.join(dir, "bank", "self"));
    const state = await expectOctober(env, [1000, "complete"]);
    assert.deepEqual((await listFiles(state)).foldersNotRead, [`bank/self: ${LINK_NOTE}`]);
  } finally {
    await removeDir(dir);
  }
});

test("a directory link to a skipped folder is ignored", async () => {
  const { dir, env } = await makeSource({ ...bankFiles(), "node_modules/pkg/x.csv": "x" }, [BANK]);
  try {
    await linkDirectory(path.join(dir, "node_modules", "pkg"), path.join(dir, "vendor"));
    await linkDirectory(path.join(dir, "node_modules"), path.join(dir, "modules"));
    const state = await expectOctober(env, [1000, "complete"]);
    assert.deepEqual((await listFiles(state)).foldersNotRead, []);
  } finally {
    await removeDir(dir);
  }
});

test("a directory link pointing outside stays rejected and keeps the glob partial", async () => {
  const outside = await makeTempDir("ldr-outside-");
  const { dir, env } = await makeSource(bankFiles(), [BANK]);
  try {
    await writeTree(outside, { "secret.csv": [HEADER, "2026-10-09,m,5000"].join("\n") });
    await linkDirectory(outside, path.join(dir, "bank", "escape"));
    const state = await openSource(env);
    const snapshot = await collectSourceSnapshot(state, OCTOBER, NOW);
    assert.deepEqual(octoberOf(snapshot), [[1000, "partial"]]);
    assert.ok(snapshot.notes.includes("bank/escape: resolves outside the data directory"));
    assert.deepEqual((await listFiles(state)).rejected, [{ path: "bank/escape", reason: "resolves outside the data directory" }]);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("file links resolve to the canonical path: inside is listed once, globs match the canonical path", async (t) => {
  const { dir, env } = await makeSource(bankFiles(), [BANK, dataset({ name: "other", metric: "other", files: "other/*.csv" })]);
  try {
    try {
      await symlink(path.join(dir, "bank", "checking-oct.csv"), path.join(dir, "bank", "aaa-link.csv"), "file");
      await symlink(path.join(dir, "bank", "aaa-link.csv"), path.join(dir, "bank", "aab-chain.csv"), "file");
      await writeTree(dir, { "other/.keep": "" });
      await symlink(path.join(dir, "bank", "checking-oct.csv"), path.join(dir, "other", "alias.csv"), "file");
    } catch {
      t.skip("file symlinks are not permitted here");
      return;
    }
    const state = await openSource(env);
    assert.deepEqual(csvPaths(state), ["bank/cards/card-oct.csv", "bank/checking-oct.csv"]);
    assert.deepEqual(state.rejected, []);
    const bank = await loadDataset(state, state.mapping.datasets[0]);
    assert.equal(bank.rows.reduce((sum, row) => sum + row.value, 0), 1000);
    assert.deepEqual(bank.aliases, []);
    const other = await loadDataset(state, state.mapping.datasets[1]);
    assert.equal(other.matched, 0);
  } finally {
    await removeDir(dir);
  }
});

test("a file link pointing outside stays rejected", async (t) => {
  const outside = await makeTempDir("ldr-outside-");
  const { dir, env } = await makeSource(bankFiles(), [BANK]);
  try {
    await writeTree(outside, { "secret.csv": "x" });
    try {
      await symlink(path.join(outside, "secret.csv"), path.join(dir, "bank", "leak.csv"), "file");
    } catch {
      t.skip("file symlinks are not permitted here");
      return;
    }
    const state = await openSource(env);
    assert.equal(state.files.some((file) => file.path === "bank/leak.csv"), false);
    assert.equal(state.rejected[0].path, "bank/leak.csv");
    assert.equal(state.rejected[0].directory, false);
  } finally {
    await removeDir(dir);
    await removeDir(outside);
  }
});

test("a dangling link is rejected as unresolvable", async () => {
  const { dir, env } = await makeSource(bankFiles(), [BANK]);
  try {
    await symlink(path.join(dir, "nowhere"), path.join(dir, "bank", "dangling"), "junction");
    const state = await openSource(env);
    assert.deepEqual(state.rejected, [{ path: "bank/dangling", reason: "cannot be resolved" }]);
  } finally {
    await removeDir(dir);
  }
});

test("couldMatchPath decides whether a glob can match a rejected path or something under it", () => {
  assert.equal(couldMatchPath("bank/**/*.csv", "bank/escape", true), true);
  assert.equal(couldMatchPath("bank/**/*.csv", "other/escape", true), false);
  assert.equal(couldMatchPath("bank/*.csv", "bank/escape", true), false);
  assert.equal(couldMatchPath("bank/*.csv", "bank/escape.csv", true), true);
  assert.equal(couldMatchPath("bank/*.csv", "bank/escape/deeper", true), false);
  assert.equal(couldMatchPath("bank/cards/*.csv", "bank", true), true);
  assert.equal(couldMatchPath("bank/cards/*.csv", "bank/other", true), false);
  assert.equal(couldMatchPath("{a,b}/*.csv", "b", true), true);
  assert.equal(couldMatchPath("{a,b}/*.csv", "c", true), false);
  assert.equal(couldMatchPath("**.csv", "anything/at/all", true), true);
  assert.equal(couldMatchPath("bank/*.csv", "bank/x.csv", false), true);
  assert.equal(couldMatchPath("bank/*.csv", "bank/x", false), false);
  assert.equal(couldMatchPath("bank/*.csv", "bank/x.csv"), true);
});
