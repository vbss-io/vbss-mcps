import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../src/util.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "xproc-child.js");
const WORKERS = 8;
const ITERATIONS = 3;
const ROUNDS = 30;
const MIN = 60000;
const SEED = "rft.seed-seed-seed-seed-0001";

function tempBase() {
  const configured = process.env.TIKTOK_TEST_TMP;
  if (configured && existsSync(configured)) return configured;
  return os.tmpdir();
}

function put(dir, rel, content) {
  const target = path.join(dir, ...rel.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  return target;
}

function tokenRow(refreshToken, { accessMs, source = "auth", fromSeq = null } = {}) {
  return {
    accessToken: accessMs === null ? null : `act.initial-${sha256(refreshToken).slice(0, 8)}-aaaa`,
    accessExpiresAt: accessMs === null ? null : new Date(Date.now() + accessMs).toISOString(),
    refreshToken,
    refreshExpiresAt: new Date(Date.now() + 100 * 86400000).toISOString(),
    refreshHash: sha256(refreshToken),
    scope: "video.list",
    obtainedAt: new Date().toISOString(),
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

function listing(dir, rel) {
  try {
    return readdirSync(path.join(dir, ...rel.split("/"))).sort();
  } catch {
    return [];
  }
}

function readChain(dir) {
  const tokens = listing(dir, "tokens/acc").map((name) => ({ seq: Number(name.slice(0, 6)), ...JSON.parse(readFileSync(path.join(dir, "tokens", "acc", name), "utf8")) }));
  return { tokens, invalid: listing(dir, "invalid/acc"), refresh: listing(dir, "refresh/acc"), history: listing(dir, "history/acc"), seeds: listing(dir, "seeds/acc") };
}

function runWave({ dir, seed = "", consumed = [], auth = 0 }) {
  return new Promise((resolve, reject) => {
    const issued = [];
    const refreshes = [];
    const used = new Set(consumed);
    const done = [];
    let exited = 0;
    const timer = setTimeout(() => reject(new Error("multi-process wave timed out")), 120000);
    for (let index = 0; index < WORKERS; index++) {
      const child = fork(CHILD, [], {
        execArgv: [],
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        env: { ...process.env, STATE_DIR: dir, SEED: seed, CHILD_INDEX: String(index), ITERATIONS: String(ITERATIONS), ROLE: index < auth ? "auth" : "worker" },
      });
      child.on("message", (message) => {
        if (message.type === "done") {
          done.push(message);
          return;
        }
        if (message.type !== "fetch") return;
        const reply = (status, body) => child.send({ id: message.id, status, body });
        if (!message.url.endsWith("/v2/oauth/token/")) {
          reply(200, { data: { user: {} }, error: { code: "ok", message: "" } });
          return;
        }
        const refreshToken = new URLSearchParams(message.body).get("refresh_token");
        refreshes.push({ used: refreshToken, reused: used.has(refreshToken) });
        setTimeout(() => {
          if (used.has(refreshToken)) {
            reply(400, { error: "invalid_grant", error_description: "refresh token already used" });
            return;
          }
          used.add(refreshToken);
          const n = issued.length + 1;
          issued.push({ used: refreshToken, access: `act.fresh-${n}-aaaaaaaaaaaa`, refresh: `rft.rotation-${n}-bbbbbbbbbbbb` });
          reply(200, { access_token: `act.fresh-${n}-aaaaaaaaaaaa`, refresh_token: `rft.rotation-${n}-bbbbbbbbbbbb`, expires_in: 86400, refresh_expires_in: 31536000, scope: "video.list" });
        }, 30 + (index % 4) * 10);
      });
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code !== 0) reject(new Error(`child exited with ${code}`));
        exited += 1;
        if (exited === WORKERS) {
          clearTimeout(timer);
          resolve({ refreshes, issued, done });
        }
      });
    }
  });
}

function assertClean(dir, result, { expectHistory = true } = {}) {
  assert.deepEqual(result.done.filter((item) => item.fatal), []);
  assert.equal(result.done.length, WORKERS);
  assert.deepEqual(walk(dir).filter((name) => name.endsWith(".tmp")), []);
  for (const name of walk(dir)) {
    if (name.endsWith(".json")) assert.doesNotThrow(() => JSON.parse(readFileSync(name, "utf8")), name);
  }
  if (expectHistory) assert.equal(readChain(dir).history.length, WORKERS * ITERATIONS, "no history lost");
}

function assertExactSuccessors(chain) {
  chain.tokens.forEach((token, index) => assert.equal(token.seq, index + 1));
  for (const token of chain.tokens.filter((item) => item.source === "refresh")) assert.equal(token.seq, token.fromSeq + 1);
}

function expiredClaim(dir, rel) {
  const target = put(dir, rel, { at: "earlier" });
  const old = new Date(Date.now() - 15 * MIN);
  utimesSync(target, old, old);
}

const R1 = "rft.initial-initial-initial";

const SCENARIOS = {
  async rotation(dir) {
    put(dir, "tokens/acc/000001.json", tokenRow(R1, { accessMs: 5 * MIN }));
    const result = await runWave({ dir });
    assertClean(dir, result);
    assert.equal(result.refreshes.length, 1, "exactly one refresh call for the rotation");
    assert.equal(result.refreshes[0].used, R1);
    assert.equal(result.refreshes.filter((item) => item.reused).length, 0, "no refresh token used twice");
    const chain = readChain(dir);
    assert.equal(chain.tokens.length, 2);
    assert.equal(chain.tokens[1].refreshToken, result.issued[0].refresh);
    assert.equal(chain.tokens[1].fromSeq, 1);
    assert.deepEqual(chain.refresh, ["1"]);
    assert.deepEqual(chain.invalid, []);
    assertExactSuccessors(chain);
    assert.ok(result.done.every((item) => item.errors.length === 0 && item.seen.every((entry) => entry.state === "valid" && entry.accessToken !== null)));
  },
  async rotationWithAuth(dir) {
    put(dir, "tokens/acc/000001.json", tokenRow(R1, { accessMs: 5 * MIN }));
    const result = await runWave({ dir, auth: 1 });
    assertClean(dir, result);
    assert.ok(result.refreshes.length <= 1, "at most one refresh call");
    assert.equal(result.refreshes.filter((item) => item.reused).length, 0);
    const chain = readChain(dir);
    assertExactSuccessors(chain);
    const current = chain.tokens.at(-1);
    assert.equal(current.source, "auth", "the auth helper result always ends current");
    assert.equal(current.seq, result.done.find((item) => item.authSeq !== null).authSeq);
    assert.deepEqual(chain.invalid, []);
    assert.ok(result.done.every((item) => item.errors.length === 0));
  },
  async deadClaim(dir) {
    put(dir, "tokens/acc/000001.json", tokenRow(R1, { accessMs: -MIN }));
    expiredClaim(dir, "refresh/acc/1");
    const result = await runWave({ dir });
    assertClean(dir, result);
    assert.equal(result.refreshes.length, 1, "a dead claim is retried at most once");
    assert.equal(result.refreshes[0].reused, false);
    const chain = readChain(dir);
    assert.deepEqual(chain.refresh, ["1", "1.retry1"]);
    assert.equal(chain.tokens.length, 2);
    assert.equal(chain.tokens[1].refreshToken, result.issued[0].refresh);
    assertExactSuccessors(chain);
  },
  async deadClaimConsumed(dir) {
    put(dir, "tokens/acc/000001.json", tokenRow(R1, { accessMs: -MIN }));
    expiredClaim(dir, "refresh/acc/1");
    const result = await runWave({ dir, consumed: [R1] });
    assertClean(dir, result);
    assert.equal(result.refreshes.length, 1, "one retry per n even when the token was consumed");
    const chain = readChain(dir);
    assert.deepEqual(chain.refresh, ["1", "1.retry1"]);
    assert.deepEqual(chain.invalid, ["1"]);
    assert.equal(chain.tokens.length, 1);
    assert.ok(result.done.every((item) => item.seen.every((entry) => entry.state === "expired" && entry.accessToken === null)));
  },
  async seedAfterAuth(dir) {
    put(dir, "tokens/acc/000001.json", tokenRow(R1, { accessMs: 5 * 3600000 }));
    const result = await runWave({ dir, seed: SEED });
    assertClean(dir, result);
    assert.equal(result.refreshes.length, 0, "an env seed never triggers a refresh over a valid chain");
    const chain = readChain(dir);
    assert.equal(chain.tokens.length, 1);
    assert.equal(chain.tokens[0].source, "auth");
    assert.deepEqual(chain.seeds, [sha256(SEED)]);
    assert.equal(JSON.parse(readFileSync(path.join(dir, "seeds", "acc", sha256(SEED)), "utf8")).seq, null);
    assert.ok(result.done.every((item) => item.errors.length === 0 && item.seen.every((entry) => entry.seq === 1)));
  },
  async seedRace(dir) {
    const result = await runWave({ dir, seed: SEED });
    assertClean(dir, result);
    assert.equal(result.refreshes.length, 1);
    assert.equal(result.refreshes[0].used, SEED);
    const chain = readChain(dir);
    assert.equal(chain.tokens.length, 2);
    assert.equal(chain.tokens[0].source, "seed");
    assert.deepEqual(chain.seeds, [sha256(SEED)]);
    assertExactSuccessors(chain);
    assert.ok(result.done.every((item) => item.errors.length === 0 && item.seen.every((entry) => entry.seq === 2 && entry.accessToken !== null)));
  },
};

async function loop(names, rounds) {
  const base = tempBase();
  for (let round = 0; round < rounds; round++) {
    const name = names[round % names.length];
    const dir = mkdtempSync(path.join(base, "tiktok-test-"));
    try {
      await SCENARIOS[name](path.join(dir));
    } catch (error) {
      error.message = `round ${round} (${name}): ${error.message}`;
      throw error;
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
}

test(
  "real processes: eight workers over many rounds rotate once, retry a dead claim once, never reuse a refresh token, lose no history and always end on the auth helper result",
  { timeout: 900000 },
  async () => {
    await loop(Object.keys(SCENARIOS), ROUNDS);
  }
);

test("real processes: with the auth helper racing eight workers over a due token the auth result always ends current", { timeout: 900000 }, async () => {
  await loop(["rotationWithAuth"], 12);
});
