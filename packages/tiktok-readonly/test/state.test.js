import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStateStore, MAX_HISTORY_DAYS } from "../src/state.js";
import { makeFs, STATE_PATH, stateOf } from "./helpers.js";

const TOTALS = { followers: 10, likes: 20, videos: 3 };

test("a missing state file reads as empty and the first write is atomic (tmp then rename, owner only)", async () => {
  const fs = makeFs();
  const store = createStateStore({ path: STATE_PATH, fs });
  assert.deepEqual(await store.read(), { version: 1, accounts: {} });
  assert.equal(await store.getAccount("retro"), null);
  assert.deepEqual(await store.getHistory("retro"), {});
  await store.saveTokens("retro", { refreshToken: "rft.abcdefghij" });
  const kinds = fs.ops.map((op) => op[0]);
  assert.deepEqual(kinds.slice(kinds.indexOf("mkdir")), ["mkdir", "write", "rename"]);
  const write = fs.ops.find((op) => op[0] === "write");
  assert.equal(write[1], `${STATE_PATH}.tmp`);
  assert.equal(write[2], 0o600);
  const rename = fs.ops.find((op) => op[0] === "rename");
  assert.deepEqual(rename.slice(1), [`${STATE_PATH}.tmp`, STATE_PATH]);
  assert.ok(!fs.files.has(`${STATE_PATH}.tmp`));
  assert.equal(stateOf(fs).accounts.retro.refreshToken, "rft.abcdefghij");
  assert.equal(fs.ops.filter((op) => op[0] === "mkdir").length, 1);
});

test("an existing directory is tolerated and saving tokens keeps the history", async () => {
  const fs = makeFs();
  fs.failOn = "mkdir";
  const store = createStateStore({ path: STATE_PATH, fs });
  await store.recordTotals("retro", "2026-11-18", TOTALS);
  await store.saveTokens("retro", { accessToken: "act.tokentokentoken" });
  const account = stateOf(fs).accounts.retro;
  assert.equal(account.accessToken, "act.tokentokentoken");
  assert.deepEqual(account.history["2026-11-18"], TOTALS);
});

test("a corrupt or odd state file is refused and never overwritten", async () => {
  for (const [content, pattern] of [["{not json", /not valid JSON/], ["[]", /unexpected shape/], ['{"accounts": []}', /unexpected shape/]]) {
    const fs = makeFs({ [STATE_PATH]: content });
    const store = createStateStore({ path: STATE_PATH, fs });
    await assert.rejects(store.saveTokens("retro", { refreshToken: "rft.abcdefghij" }), pattern);
    assert.equal(fs.files.get(STATE_PATH), content);
  }
  const denied = makeFs();
  denied.readFile = async () => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  };
  await assert.rejects(createStateStore({ path: STATE_PATH, fs: denied }).read(), /failed to read the state file \(EACCES\)/);
  const odd = makeFs();
  odd.readFile = async () => {
    throw new Error("no code");
  };
  await assert.rejects(createStateStore({ path: STATE_PATH, fs: odd }).read(), /\(unknown\)/);
});

test("a failed write cleans the temporary file, keeps the old state and does not leak contents", async () => {
  const fs = makeFs({ [STATE_PATH]: JSON.stringify({ version: 1, accounts: { retro: { refreshToken: "rft.oldoldoldold" } } }) });
  const store = createStateStore({ path: STATE_PATH, fs });
  for (const stage of ["write", "rename"]) {
    fs.failOn = stage;
    const error = await store.saveTokens("retro", { refreshToken: "rft.newnewnewnew" }).catch((caught) => caught);
    assert.match(error.message, /failed to write the state file/);
    assert.ok(!error.message.includes("rft."));
    assert.equal(stateOf(fs).accounts.retro.refreshToken, "rft.oldoldoldold");
    assert.ok(!fs.files.has(`${STATE_PATH}.tmp`));
  }
  fs.failOn = null;
  await store.saveTokens("retro", { refreshToken: "rft.newnewnewnew" });
  assert.equal(stateOf(fs).accounts.retro.refreshToken, "rft.newnewnewnew");
});

test("recording totals is idempotent per day: unchanged values do not write, changed values overwrite the same day", async () => {
  const fs = makeFs();
  const store = createStateStore({ path: STATE_PATH, fs });
  assert.equal(await store.recordTotals("retro", "2026-11-18", TOTALS), true);
  const writes = () => fs.ops.filter((op) => op[0] === "write").length;
  assert.equal(writes(), 1);
  assert.equal(await store.recordTotals("retro", "2026-11-18", { ...TOTALS }), false);
  assert.equal(writes(), 1);
  assert.equal(await store.recordTotals("retro", "2026-11-18", { ...TOTALS, followers: 11 }), true);
  assert.equal(writes(), 2);
  assert.deepEqual(Object.keys(stateOf(fs).accounts.retro.history), ["2026-11-18"]);
  assert.equal(stateOf(fs).accounts.retro.history["2026-11-18"].followers, 11);
  await store.recordTotals("imag", "2026-11-18", TOTALS);
  assert.deepEqual(Object.keys(stateOf(fs).accounts).sort(), ["imag", "retro"]);
});

test("history is capped per account at 1000 days keeping the newest", async () => {
  const fs = makeFs();
  const store = createStateStore({ path: STATE_PATH, fs, maxHistoryDays: 3 });
  for (const day of ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14"]) {
    await store.recordTotals("retro", day, TOTALS);
  }
  assert.deepEqual(Object.keys(stateOf(fs).accounts.retro.history), ["2026-11-12", "2026-11-13", "2026-11-14"]);
  assert.equal(MAX_HISTORY_DAYS, 1000);
  const big = {};
  for (let index = 0; index < MAX_HISTORY_DAYS; index++) {
    big[new Date(Date.UTC(2020, 0, 1 + index)).toISOString().slice(0, 10)] = TOTALS;
  }
  const full = makeFs({ [STATE_PATH]: JSON.stringify({ version: 1, accounts: { retro: { history: big } } }) });
  const fullStore = createStateStore({ path: STATE_PATH, fs: full });
  await fullStore.recordTotals("retro", "2026-11-18", TOTALS);
  const days = Object.keys(stateOf(full).accounts.retro.history);
  assert.equal(days.length, 1000);
  assert.ok(!days.includes("2020-01-01"));
  assert.ok(days.includes("2026-11-18"));
});

test("concurrent updates are serialized and none is lost", async () => {
  const fs = makeFs();
  const store = createStateStore({ path: STATE_PATH, fs });
  await Promise.all([
    store.recordTotals("retro", "2026-11-16", TOTALS),
    store.recordTotals("retro", "2026-11-17", TOTALS),
    store.recordTotals("retro", "2026-11-18", TOTALS),
    store.saveTokens("retro", { refreshToken: "rft.concurrentconc" }),
  ]);
  const account = stateOf(fs).accounts.retro;
  assert.equal(Object.keys(account.history).length, 3);
  assert.equal(account.refreshToken, "rft.concurrentconc");
});

test("the default file system writes a real file atomically inside a temp directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "tiktok-state-"));
  try {
    const path = join(root, "nested", "state.json");
    mkdirSync(join(root, "nested"));
    const store = createStateStore({ path });
    await store.saveTokens("retro", { refreshToken: "rft.realrealreal" });
    await store.recordTotals("retro", "2026-11-18", TOTALS);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).accounts.retro.history["2026-11-18"].videos, 3);
    assert.deepEqual(readdirSync(join(root, "nested")), ["state.json"]);
    await store.saveTokens("retro", { refreshToken: "rft.realrealreal" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
