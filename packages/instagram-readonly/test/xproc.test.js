import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha } from "./helpers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "xproc-child.js");
const SEED = "IGAAseed-token-1234567890abcdef";
const T0 = "IGAAtoken0-1234567890abcdef";
const DAY = 86400000;
const PROCESSES = 8;
const ITERATIONS = 4;
const START = new Date("2026-11-18T12:00:00Z");

function runWave({ stateFile, fixedNow, dayBase }) {
  return new Promise((resolve, reject) => {
    const refreshes = [];
    const done = [];
    let exited = 0;
    const timer = setTimeout(() => reject(new Error("multi-process wave timed out")), 90000);
    for (let index = 0; index < PROCESSES; index++) {
      const child = fork(CHILD, [], {
        execArgv: [],
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        env: {
          ...process.env,
          STATE_FILE: stateFile,
          SEED,
          CHILD_INDEX: String(index),
          ITERATIONS: String(ITERATIONS),
          FIXED_NOW: fixedNow.toISOString(),
          DAY_BASE: dayBase,
        },
      });
      child.on("message", (message) => {
        if (message.type === "refresh") refreshes.push(message);
        if (message.type === "done") done.push(message);
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        assert.equal(code, 0);
        exited += 1;
        if (exited === PROCESSES) {
          clearTimeout(timer);
          resolve({ refreshes, done });
        }
      });
    }
  });
}

async function scenario(lockContent) {
  const dir = path.join(HERE, `.tmp-xproc-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir);
  try {
    const stateFile = path.join(dir, "state.json");
    const lockFile = `${stateFile}.lock`;
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        accounts: {
          acc: {
            token: T0,
            seedHash: sha(SEED),
            adoptedSeeds: [sha(SEED)],
            obtainedAt: new Date(START.getTime() - 50 * DAY).toISOString(),
            expiresAt: new Date(START.getTime() + 10 * DAY).toISOString(),
            expiryKnown: true,
            history: { "2025-12-31": { followers: 1, follows: 1, mediaCount: 1 } },
          },
        },
      })
    );
    writeFileSync(lockFile, lockContent);
    const old = new Date(Date.now() - 5 * 60 * 1000);
    utimesSync(lockFile, old, old);

    const first = await runWave({ stateFile, fixedNow: START, dayBase: "2026-01-01" });
    assert.deepEqual(first.done.filter((item) => item.error), []);
    assert.equal(first.done.length, PROCESSES);
    assert.equal(first.refreshes.length, 1, "one refresh for the first rotation");
    assert.equal(first.refreshes[0].usedToken, T0);
    const firstToken = first.refreshes[0].token;
    for (const item of first.done) assert.ok(item.seen.every((token) => token === firstToken));
    let saved = JSON.parse(readFileSync(stateFile, "utf8")).accounts.acc;
    assert.equal(saved.token, firstToken);
    assert.equal(saved.expiresAt, new Date(START.getTime() + 5184000 * 1000).toISOString());
    assert.equal(Object.keys(saved.history).length, 1 + PROCESSES * ITERATIONS);

    const later = new Date(START.getTime() + 45 * DAY);
    const second = await runWave({ stateFile, fixedNow: later, dayBase: "2026-06-01" });
    assert.deepEqual(second.done.filter((item) => item.error), []);
    assert.equal(second.refreshes.length, 1, "one refresh for the second rotation");
    assert.equal(second.refreshes[0].usedToken, firstToken);
    const secondToken = second.refreshes[0].token;
    assert.notEqual(secondToken, firstToken);
    for (const item of second.done) assert.ok(item.seen.every((token) => token === secondToken));
    saved = JSON.parse(readFileSync(stateFile, "utf8")).accounts.acc;
    assert.equal(saved.token, secondToken);
    assert.equal(saved.seedHash, sha(SEED));
    assert.equal(Object.keys(saved.history).length, 1 + 2 * PROCESSES * ITERATIONS);
    assert.deepEqual(readdirSync(dir), ["state.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

test("real processes: eight writers behind a stale JSON lock rotate the token once per rotation and lose no history", { timeout: 180000 }, async () => {
  await scenario(JSON.stringify({ pid: 424242, owner: "dead-process", at: "2026-11-18T11:00:00.000Z" }));
});

test("real processes: eight writers behind a garbage lock with an old mtime rotate the token once per rotation and lose no history", { timeout: 180000 }, async () => {
  await scenario("\u0000\u0000not json at all");
});
