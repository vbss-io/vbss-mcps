import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { addDays, utcDay } from "../src/util.js";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "worker.js");
const BASE = path.join(import.meta.dirname, ".tmp-multiproc");
const BUDGET = 6;
const PROCESSES = 8;
const ATTEMPTS = 4;
const SEEDED_DAYS = ["2026-01-01", "2026-01-02", "2026-01-03"];

function seedState(file) {
  const history = Object.fromEntries(SEEDED_DAYS.map((day) => [day, { collectedAt: `${day}T00:00:00.000Z`, totals: { sessions: 7 }, devices: null }]));
  fs.writeFileSync(file, JSON.stringify({ version: 1, projects: { indigo: { history } } }));
}

function seedStaleJsonLock(lockFile) {
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: new Date(Date.now() - 120000).toISOString(), token: "dead-holder" }));
}

function seedGarbageLock(lockFile) {
  fs.writeFileSync(lockFile, "garbage");
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(lockFile, old, old);
}

function runWorkers(stateFile) {
  const children = [];
  const results = [];
  const config = JSON.stringify({ stateFile, budget: BUDGET, attempts: ATTEMPTS });
  const finished = [];
  const ready = [];
  for (let index = 0; index < PROCESSES; index++) {
    const child = fork(FIXTURE, [], { env: { ...process.env, WORKER_CONFIG: config }, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    children.push(child);
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    ready.push(new Promise((resolve, reject) => {
      child.once("message", (message) => (message.type === "ready" ? resolve() : reject(new Error("unexpected message"))));
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`worker exited early (${code}): ${stderr}`)));
    }));
    finished.push(new Promise((resolve, reject) => {
      child.on("message", (message) => {
        if (message.type === "done") results.push(message);
      });
      child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker failed (${code}): ${stderr}`))));
    }));
  }
  return {
    children,
    results,
    async start() {
      await Promise.all(ready);
      for (const child of children) child.send("go");
      await Promise.all(finished);
    },
  };
}

async function scenario(name, seedLock) {
  fs.mkdirSync(BASE, { recursive: true });
  const dir = fs.mkdtempSync(path.join(BASE, `${name}-`));
  const stateFile = path.join(dir, "state.json");
  const run = runWorkers(stateFile);
  try {
    seedState(stateFile);
    seedLock(`${stateFile}.lock`);
    const dayBefore = utcDay(new Date());
    await run.start();
    const dayAfter = utcDay(new Date());
    assert.equal(dayBefore, dayAfter, "the scenario crossed UTC midnight, rerun it");
    const totalCalls = run.results.reduce((sum, result) => sum + result.calls, 0);
    assert.equal(run.results.length, PROCESSES);
    assert.ok(totalCalls <= BUDGET, `${totalCalls} API calls with a budget of ${BUDGET}`);
    assert.equal(totalCalls, BUDGET);
    assert.ok(run.results.every((result) => result.failed === 0), JSON.stringify(run.results));
    const collected = run.results.filter((result) => result.collection === "collected").length;
    assert.ok(collected <= 1, `${collected} processes collected the same day`);
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8")).projects.indigo;
    assert.equal(state.ledger.count, totalCalls);
    assert.equal(state.ledger.day, dayAfter);
    const days = Object.keys(state.history).sort();
    assert.deepEqual(days, collected === 1 ? [...SEEDED_DAYS, addDays(dayAfter, -1)] : SEEDED_DAYS);
    assert.equal(state.history["2026-01-02"].totals.sessions, 7);
    assert.equal(state.lastCollectedDay, collected === 1 ? dayAfter : null);
    assert.equal(state.collection, null);
    assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
  } finally {
    for (const child of run.children) child.kill();
    fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("8 real processes with a seeded stale JSON lock never exceed the budget and lose no history", { timeout: 90000 }, async () => {
  await scenario("stale-json", seedStaleJsonLock);
});

test("8 real processes with a garbage lock of old mtime never exceed the budget and lose no history", { timeout: 90000 }, async () => {
  await scenario("garbage", seedGarbageLock);
});

test("8 real processes without any seeded lock never exceed the budget and lose no history", { timeout: 90000 }, async () => {
  await scenario("clean", () => {});
});
