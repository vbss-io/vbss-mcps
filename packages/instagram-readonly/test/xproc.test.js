import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha } from "./helpers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "xproc-child.js");
const SEED = "IGAAseed-token-1234567890abcdef";
const SEED_NEW = "IGAAnewseed-token-1234567890abcdef";
const T1 = "IGAAtoken1-1234567890abcdef";
const T2 = "IGAAtoken2-1234567890abcdef";
const DAY = 86400000;
const PROCESSES = 8;
const ITERATIONS = 3;
const ROUNDS = 24;
const NOW = new Date("2026-11-18T12:00:00Z");

function put(dir, rel, content) {
  const target = path.join(dir, ...rel.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  return target;
}

function tokenRow(token, ageMs, remainingMs, source = "refresh", fromSeq = null) {
  return {
    tokenHash: sha(token),
    token,
    obtainedAt: new Date(NOW.getTime() - ageMs).toISOString(),
    expiresAt: remainingMs === null ? null : new Date(NOW.getTime() + remainingMs).toISOString(),
    source,
    fromSeq,
  };
}

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

function readChain(dir) {
  const tokens = readdirSync(path.join(dir, "tokens", "acc"))
    .sort()
    .map((name) => ({ seq: Number(name.slice(0, 6)), ...JSON.parse(readFileSync(path.join(dir, "tokens", "acc", name), "utf8")) }));
  const listing = (rel) => {
    try {
      return readdirSync(path.join(dir, ...rel.split("/"))).sort();
    } catch {
      return [];
    }
  };
  return { tokens, invalid: listing("invalid/acc"), refresh: listing("refresh/acc"), history: listing("history/acc") };
}

function runWave({ dir, seed, role = () => "worker", staleSeq = "1", dayBase }) {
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
          STATE_DIR: dir,
          SEED: typeof seed === "function" ? seed(index) : seed,
          CHILD_INDEX: String(index),
          ITERATIONS: String(ITERATIONS),
          FIXED_NOW: NOW.toISOString(),
          DAY_BASE: dayBase,
          ROLE: role(index),
          STALE_SEQ: staleSeq,
        },
      });
      child.on("message", (message) => {
        if (message.type === "refresh") refreshes.push(message);
        if (message.type === "done") done.push(message);
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code !== 0) reject(new Error(`child exited with ${code}`));
        exited += 1;
        if (exited === PROCESSES) {
          clearTimeout(timer);
          resolve({ refreshes, done });
        }
      });
    }
  });
}

function assertClean(dir, result) {
  assert.deepEqual(result.done.filter((item) => item.error), []);
  assert.equal(result.done.length, PROCESSES);
  const leftovers = walk(dir).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
  for (const name of walk(dir)) {
    if (name.endsWith(".json")) assert.doesNotThrow(() => JSON.parse(readFileSync(name, "utf8")), name);
  }
  assert.equal(readChain(dir).history.length, PROCESSES * ITERATIONS);
}

function seedBase(dir, { ageMs, remainingMs, extra = () => {} }) {
  put(dir, "tokens/acc/000001.json", tokenRow(T1, ageMs, remainingMs));
  put(dir, `seeds/acc/${sha(SEED)}`, { at: NOW.toISOString(), seq: 1 });
  extra();
}

const SCENARIOS = {
  async rotation(dir) {
    seedBase(dir, { ageMs: 50 * DAY, remainingMs: 10 * DAY });
    const result = await runWave({ dir, seed: SEED, dayBase: "2026-01-01" });
    assertClean(dir, result);
    assert.equal(result.refreshes.length, 1, "exactly one refresh call for the rotation");
    assert.equal(result.refreshes[0].usedToken, T1);
    const chain = readChain(dir);
    assert.equal(chain.tokens.length, 2);
    assert.equal(chain.tokens[1].token, result.refreshes[0].token);
    assert.equal(chain.tokens[1].fromSeq, 1);
    assert.deepEqual(chain.refresh, ["1"]);
    assert.deepEqual(chain.invalid, []);
    assert.ok(result.done.every((item) => item.seen.every((entry) => entry.state === "valid")));
  },
  async deadClaim(dir) {
    seedBase(dir, {
      ageMs: 50 * DAY,
      remainingMs: 10 * DAY,
      extra: () => {
        const claim = put(dir, "refresh/acc/1", { at: "2026-11-18T11:00:00.000Z" });
        const old = new Date(Date.now() - 10 * 60 * 1000);
        utimesSync(claim, old, old);
      },
    });
    const result = await runWave({ dir, seed: SEED, dayBase: "2026-01-01" });
    assertClean(dir, result);
    assert.equal(result.refreshes.length, 1, "a dead claim is retried at most once");
    const chain = readChain(dir);
    assert.deepEqual(chain.refresh, ["1", "1.retry1"]);
    assert.equal(chain.tokens.length, 2);
    assert.equal(chain.tokens[1].token, result.refreshes[0].token);
  },
  async staleInvalidation(dir) {
    seedBase(dir, {
      ageMs: 20 * DAY,
      remainingMs: 40 * DAY,
      extra: () => put(dir, "tokens/acc/000002.json", tokenRow(T2, 1 * DAY / 2, 59 * DAY)),
    });
    const result = await runWave({ dir, seed: SEED, role: (index) => (index < 4 ? "stale" : "worker"), staleSeq: "1", dayBase: "2026-01-01" });
    assertClean(dir, result);
    assert.equal(result.refreshes.length, 0);
    const chain = readChain(dir);
    assert.deepEqual(chain.invalid, ["1"]);
    assert.equal(chain.tokens.length, 2);
    assert.ok(result.done.every((item) => item.seen.every((entry) => entry.seq === 2 && entry.state === "valid" && entry.token === T2)));
  },
  async dueWithNewSeed(dir) {
    seedBase(dir, { ageMs: 50 * DAY, remainingMs: 10 * DAY });
    const result = await runWave({ dir, seed: (index) => (index % 2 === 0 ? SEED : SEED_NEW), dayBase: "2026-01-01" });
    assertClean(dir, result);
    const chain = readChain(dir);
    const current = chain.tokens.at(-1);
    assert.equal(current.token, SEED_NEW, "the new seed ends current");
    assert.equal(current.source, "seed");
    assert.equal(chain.tokens.filter((token) => token.tokenHash === sha(SEED_NEW)).length, 1);
    assert.ok(result.refreshes.length <= 1);
    for (const token of chain.tokens.filter((item) => item.source === "refresh")) assert.equal(token.seq, token.fromSeq + 1);
    assert.deepEqual(chain.invalid, []);
  },
  async mixedSeeds(dir) {
    seedBase(dir, { ageMs: 5 * DAY, remainingMs: 40 * DAY });
    const result = await runWave({ dir, seed: (index) => (index < 4 ? SEED : SEED_NEW), dayBase: "2026-01-01" });
    assertClean(dir, result);
    assert.equal(result.refreshes.length, 0);
    const chain = readChain(dir);
    const adopted = chain.tokens.filter((token) => token.source === "seed" && token.tokenHash === sha(SEED_NEW));
    assert.equal(adopted.length, 1, "the new seed is adopted exactly once");
    assert.equal(chain.tokens.filter((token) => token.tokenHash === sha(SEED)).length, 0, "the seen seed is never adopted again");
    assert.equal(chain.tokens.length, 2);
    const again = await runWave({ dir, seed: (index) => (index % 2 === 0 ? SEED : SEED_NEW), dayBase: "2026-06-01" });
    assert.deepEqual(again.done.filter((item) => item.error), []);
    assert.equal(readChain(dir).tokens.length, 2);
    assert.ok(again.done.every((item) => item.seen.every((entry) => entry.token === SEED_NEW && entry.seq === 2)));
  },
};

async function loop(names, rounds) {
  for (let round = 0; round < rounds; round++) {
    const name = names[round % names.length];
    const dir = path.join(HERE, `.tmp-xproc-${randomBytes(4).toString("hex")}`);
    mkdirSync(dir);
    try {
      await SCENARIOS[name](dir);
    } catch (error) {
      error.message = `round ${round} (${name}): ${error.message}`;
      throw error;
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
}

test(
  "real processes: eight workers over many rounds rotate once, retry a dead claim once, ignore stale invalidations, never flip seeds and lose no history",
  { timeout: 600000 },
  async () => {
    await loop(Object.keys(SCENARIOS), 30);
  }
);

test("real processes: with the old token due, half the workers on the old seed and half on a new one, the new seed always ends current", { timeout: 600000 }, async () => {
  await loop(["dueWithNewSeed"], 32);
});
