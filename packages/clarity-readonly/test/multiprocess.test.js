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
const ROUNDS = 24;
const ROLES = ["live", "snapshot", "health"];
const SEEDED_DAYS = ["2026-01-01", "2026-01-02", "2026-01-03"];
const KEY = "indigo";

function seedFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function seedRound(stateDir, kind, today) {
  for (const day of SEEDED_DAYS) {
    seedFile(path.join(stateDir, "history", KEY, `${day}.json`), JSON.stringify({ collectedAt: `${day}T00:00:00.000Z`, totals: { sessions: 7 }, devices: null }));
  }
  if (kind === "dead-claim") {
    const at = new Date(Date.now() - 11 * 60000).toISOString();
    seedFile(path.join(stateDir, "claims", KEY, today), JSON.stringify({ pid: 999999, at }));
  }
}

function readdirOrEmpty(dir, options) {
  try {
    return fs.readdirSync(dir, options);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function listFiles(dir, found = []) {
  for (const entry of readdirOrEmpty(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(target, found);
    else found.push(target);
  }
  return found;
}

function startWorkers() {
  const workers = [];
  for (let index = 0; index < PROCESSES; index++) {
    const child = fork(FIXTURE, [], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const worker = { child, stderr: "", ready: null, waiting: new Map() };
    child.stderr.on("data", (chunk) => {
      worker.stderr += chunk;
    });
    worker.ready = new Promise((resolve, reject) => {
      child.on("message", (message) => {
        if (message.type === "ready") resolve();
        if (message.type === "done") worker.waiting.get(message.round)?.(message);
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`worker exited (${code}): ${worker.stderr}`)));
    });
    worker.ready.catch(() => {});
    workers.push(worker);
  }
  return workers;
}

function runRound(workers, round, stateDir) {
  return Promise.all(
    workers.map(
      (worker, index) =>
        new Promise((resolve, reject) => {
          worker.waiting.set(round, resolve);
          worker.ready.catch(reject);
          worker.child.send({ type: "round", round, stateDir, budget: BUDGET, role: ROLES[index % ROLES.length] });
        })
    )
  );
}

test("8 real processes share one state directory without ever exceeding the budget or losing history", { timeout: 180000 }, async () => {
  fs.mkdirSync(BASE, { recursive: true });
  const workers = startWorkers();
  let verifiedRounds = 0;
  try {
    await Promise.all(workers.map((worker) => worker.ready));
    for (let round = 0; round < ROUNDS; round++) {
      const kind = round % 3 === 1 ? "dead-claim" : "clean";
      const roundDir = path.join(BASE, `round-${round}`);
      const stateDir = path.join(roundDir, "state");
      fs.mkdirSync(roundDir, { recursive: true });
      const today = utcDay(new Date());
      if (round % 3 !== 0) seedRound(stateDir, kind, today);
      const results = await runRound(workers, round, stateDir);
      if (utcDay(new Date()) !== today) continue;
      verifiedRounds += 1;

      const slots = listFiles(path.join(stateDir, "ledger", today, KEY)).map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
      const totalCalls = results.reduce((sum, result) => sum + result.calls, 0);
      assert.ok(totalCalls <= BUDGET, `round ${round}: ${totalCalls} API calls with a budget of ${BUDGET}`);
      assert.equal(slots.length, totalCalls, `round ${round}: every call needs exactly one reservation`);
      assert.ok(results.every((result) => result.failed === 0), `round ${round}: ${JSON.stringify(results)}`);

      const collected = results.filter((result) => result.collection === "collected").length;
      assert.equal(collected, 1, `round ${round}: the day must be collected exactly once even when live calls use their whole share`);
      assert.ok(slots.filter((slot) => slot.purpose === "live").length <= BUDGET - 2, `round ${round}: live calls took more than their share`);
      assert.ok(slots.filter((slot) => slot.purpose === "collect-totals").length <= 1, `round ${round}: totals collected twice`);
      const claims = readdirOrEmpty(path.join(stateDir, "claims", KEY)).sort();
      assert.ok(claims.length <= 2, `round ${round}: ${claims}`);
      assert.ok(claims.filter((name) => !name.endsWith(".retry")).every((name) => name === today), `round ${round}: ${claims}`);
      if (kind === "clean") assert.ok(!claims.some((name) => name.endsWith(".retry")), `round ${round}: unexpected retry claim`);
      if (collected === 1) assert.ok(claims.includes(today));

      const seeded = round % 3 !== 0;
      const expectedDays = [...(seeded ? SEEDED_DAYS : []), ...(collected === 1 ? [addDays(today, -1)] : [])];
      const history = readdirOrEmpty(path.join(stateDir, "history", KEY)).sort();
      assert.deepEqual(history, expectedDays.map((day) => `${day}.json`), `round ${round}: history changed`);
      const leftovers = listFiles(stateDir).filter((file) => file.endsWith(".tmp"));
      assert.deepEqual(leftovers, []);
    }
    assert.ok(verifiedRounds >= ROUNDS - 2, `only ${verifiedRounds} rounds could be verified`);
  } finally {
    for (const worker of workers) worker.child.kill();
    fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
