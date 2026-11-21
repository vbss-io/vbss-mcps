import assert from "node:assert/strict";
import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { rollupDay } from "../src/history.js";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "worker.js");
const BASE = path.join(import.meta.dirname, ".tmp-multiproc");
const PROCESSES = 8;
const ROUNDS = 6;
const PER_WRITER = 24;
const TARGETS = ["api", "web"];

function startWorkers() {
  return Array.from({ length: PROCESSES }, () => {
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
    return worker;
  });
}

function runRound(workers, round, stateDir, at) {
  return Promise.all(
    workers.map(
      (worker, index) =>
        new Promise((resolve, reject) => {
          worker.waiting.set(round, resolve);
          worker.ready.catch(reject);
          worker.child.send({ type: "round", round, stateDir, at, count: PER_WRITER, targets: TARGETS, role: index % 4 === 3 ? "reader" : "writer" });
        })
    )
  );
}

function listFiles(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(target, found);
    else found.push(target);
  }
  return found;
}

test("8 real processes record checks into one state directory with the same timestamp and lose none", { timeout: 120000 }, async () => {
  fs.mkdirSync(BASE, { recursive: true });
  const workers = startWorkers();
  try {
    await Promise.all(workers.map((worker) => worker.ready));
    for (let round = 0; round < ROUNDS; round++) {
      const roundDir = path.join(BASE, `round-${round}`);
      const stateDir = path.join(roundDir, "state");
      fs.mkdirSync(roundDir, { recursive: true });
      const at = new Date().toISOString();
      const results = await runRound(workers, round, stateDir, at);
      assert.ok(results.every((result) => result.failed === 0), `round ${round}: ${JSON.stringify(results)}`);

      const writers = workers.length - Math.floor(PROCESSES / 4);
      const expected = writers * PER_WRITER;
      const files = listFiles(path.join(stateDir, "checks"));
      assert.equal(files.length, expected, `round ${round}: lost or duplicated checks`);
      assert.equal(new Set(files.map((file) => path.basename(file))).size, expected, `round ${round}: file names collided`);
      assert.ok(files.every((file) => file.endsWith(".json")), `round ${round}: leftover non-json file`);
      const parsed = files.map((file) => JSON.parse(fs.readFileSync(file, "utf8")));
      assert.ok(parsed.every((check) => check.at === at && TARGETS.includes(check.target)));
      for (const target of TARGETS) {
        const own = parsed.filter((check) => check.target === target);
        assert.equal(rollupDay(own).checks, own.length);
        assert.equal(own.length, expected / TARGETS.length);
      }
    }
  } finally {
    for (const worker of workers) worker.child.kill();
    fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
