import { test } from "node:test";
import assert from "node:assert/strict";
import { createStore, IMPORT_RETRIES, ORPHAN_MS, WAIT_MS } from "../src/store.js";
import { CLAIM_DEAD_MS, SEED_RETRIES } from "../src/token.js";
import { collectSourceHealth } from "../src/source.js";
import {
  ACCOUNTS,
  at,
  healthyRoute,
  json,
  makeContext,
  makeFs,
  NOW,
  REFRESHED,
  SEED,
  SEED_B,
  seedMarker,
  sha,
  STATE_DIR,
  STATE_FILE,
  tokenFile,
  viewOf,
} from "./helpers.js";

const DAY = 86400000;
const account = ACCOUNTS[0];
const accountB = { ...account, seedToken: SEED_B };

function due(extra = {}) {
  return { ...tokenFile({ ageMs: 50 * DAY, remainingMs: 10 * DAY }), ...seedMarker(), ...extra };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function shared(route, files) {
  const clock = { now: NOW };
  const sharedFiles = new Map();
  const sharedDirs = new Set();
  const first = makeContext(route, { files, sharedFiles, sharedDirs, clock });
  const second = makeContext(route, { sharedFiles, sharedDirs, clock });
  return { first, second, clock, sharedFiles };
}

test("a refresh of token N creates exactly N+1: if a new seed took N+1 meanwhile the refreshed token is discarded and the seed stays current", async () => {
  const gate = deferred();
  const route = (call) => (call.path === "/refresh_access_token" ? gate.promise.then(() => json({ access_token: REFRESHED, expires_in: 5184000 })) : healthyRoute(call));
  const { first: A, second: B } = shared(route, due());
  const aRun = A.tokens.ensureFresh(account);
  await wait(20);
  const adopted = await B.tokens.ensureFresh(accountB);
  assert.equal(adopted.seq, 2);
  gate.resolve();
  const session = await aRun;
  assert.equal(session.refreshed, false);
  assert.equal(session.refreshDiscarded, true);
  assert.equal(session.seq, 2);
  assert.equal(session.token, SEED_B);
  const view = viewOf(A);
  assert.equal(view.tokens.length, 2);
  assert.equal(view.current.source, "seed");
  assert.ok(!view.tokens.some((token) => token.token === REFRESHED));
});

test("a refresh that wins the race keeps N+1 and a seed adopted afterwards goes on top", async () => {
  const { first: A, second: B } = shared(healthyRoute, due());
  const refreshed = await A.tokens.ensureFresh(account);
  assert.equal(refreshed.seq, 2);
  const adopted = await B.tokens.ensureFresh(accountB);
  assert.equal(adopted.seq, 3);
  assert.deepEqual(viewOf(A).tokens.map((token) => token.source), ["refresh", "refresh", "seed"]);
});

test("after winning the claim the refresher re-checks that N is still the highest and abandons without calling the API", async () => {
  const { first: A, sharedFiles } = shared(healthyRoute, due());
  const original = A.store.exclusive;
  A.store.exclusive = async (rel, data) => {
    const won = await original(rel, data);
    if (rel.startsWith("refresh/")) {
      for (const [name, content] of Object.entries(tokenFile({ seq: 2, token: "IGAAtoken2-1234567890abcdef", ageMs: 0, remainingMs: null, source: "seed" }))) sharedFiles.set(name, content);
    }
    return won;
  };
  const session = await A.tokens.ensureFresh(account);
  assert.equal(session.seq, 2);
  assert.equal(session.refreshed, false);
  assert.equal(session.refreshDiscarded, false);
  assert.equal(A.calls.filter((call) => call.path === "/refresh_access_token").length, 0);
});

test("a junk file sitting on N+1 blocks the refresh result until it is two minutes old, then it is replaced", async () => {
  const junk = at("tokens", "ridgeline", "000002.json");
  const young = makeContext(healthyRoute, { files: due({ [junk]: "" }) });
  const blocked = await young.tokens.ensureFresh(account);
  assert.equal(blocked.refreshDiscarded, true);
  assert.equal(blocked.seq, 1);
  const old = makeContext(healthyRoute, { files: due({ [junk]: "" }) });
  old.fs.mtimes.set(junk, NOW.getTime() - ORPHAN_MS - 1000);
  const replaced = await old.tokens.ensureFresh(account);
  assert.equal(replaced.refreshed, true);
  assert.equal(replaced.seq, 2);
  const valid = makeContext(healthyRoute, { files: due({ ...tokenFile({ seq: 2, token: "IGAAtoken2-1234567890abcdef", ageMs: 0, remainingMs: null, source: "seed" }) }) });
  valid.fs.mtimes.set(junk, NOW.getTime() - 10 * ORPHAN_MS);
  assert.equal((await valid.tokens.ensureFresh(account)).seq, 2);
  assert.equal(valid.calls.filter((call) => call.path === "/refresh_access_token").length, 0);
});

test("health reports a discarded refresh in the details", async () => {
  const ctx = makeContext(healthyRoute, { files: due({ [at("tokens", "ridgeline", "000002.json")]: "" }) });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.details["account.ridgeline.token.refreshDiscarded"], true);
  const clean = makeContext(healthyRoute, { files: tokenFile({ ageMs: DAY, remainingMs: 40 * DAY }) });
  assert.equal((await collectSourceHealth(clean, NOW)).details["account.ridgeline.token.refreshDiscarded"], false);
});

test("an empty seed marker is an orphan aged by its mtime and is rescued through numbered retries", async () => {
  const marker = at("seeds", "ridgeline", sha(SEED));
  const young = makeContext(healthyRoute, { files: { [marker]: "" }, store: { sleep: async () => {} } });
  young.fs.mtimes.set(marker, NOW.getTime() - 30000);
  await assert.rejects(young.tokens.ensureFresh(account), /no Instagram token is available/);
  const first = makeContext(healthyRoute, { files: { [marker]: "" } });
  first.fs.mtimes.set(marker, NOW.getTime() - CLAIM_DEAD_MS - 1000);
  assert.equal((await first.tokens.ensureFresh(account)).token, SEED);
  assert.ok(first.fs.files.has(`${marker}.retry1`));
  const second = makeContext(healthyRoute, { files: { [marker]: "", [`${marker}.retry1`]: "" } });
  second.fs.mtimes.set(marker, NOW.getTime() - 9 * CLAIM_DEAD_MS);
  second.fs.mtimes.set(`${marker}.retry1`, NOW.getTime() - CLAIM_DEAD_MS - 1000);
  assert.equal((await second.tokens.ensureFresh(account)).token, SEED);
  assert.ok(second.fs.files.has(`${marker}.retry2`));
  const waiting = makeContext(healthyRoute, { files: { [marker]: "", [`${marker}.retry1`]: "" }, store: { sleep: async () => {} } });
  waiting.fs.mtimes.set(marker, NOW.getTime() - 9 * CLAIM_DEAD_MS);
  waiting.fs.mtimes.set(`${marker}.retry1`, NOW.getTime() - 1000);
  await assert.rejects(waiting.tokens.ensureFresh(account), /no Instagram token is available/);
  assert.ok(!waiting.fs.files.has(`${marker}.retry2`));
});

test("seed rescue gives up after the maximum number of retries", async () => {
  const marker = at("seeds", "ridgeline", sha(SEED));
  const files = { [marker]: "" };
  for (let attempt = 1; attempt <= SEED_RETRIES; attempt++) files[`${marker}.retry${attempt}`] = "";
  const ctx = makeContext(healthyRoute, { files, store: { sleep: async () => {} } });
  for (const name of Object.keys(files)) ctx.fs.mtimes.set(name, NOW.getTime() - 9 * CLAIM_DEAD_MS);
  await assert.rejects(ctx.tokens.ensureFresh(account), /no Instagram token is available/);
  assert.ok(!ctx.fs.files.has(`${marker}.retry${SEED_RETRIES + 1}`));
});

test("an env seed whose token already is in the chain is marked as seen without a new seq or an expiry reset", async () => {
  const ctx = makeContext(healthyRoute, { files: tokenFile({ token: SEED, ageMs: 5 * DAY, remainingMs: 40 * DAY, source: "refresh" }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.seq, 1);
  assert.equal(session.credential.state, "valid");
  const view = viewOf(ctx);
  assert.equal(view.tokens.length, 1);
  assert.equal(view.current.expiresAt, new Date(NOW.getTime() + 40 * DAY).toISOString());
  assert.equal(JSON.parse(ctx.fs.files.get(at("seeds", "ridgeline", sha(SEED)))).seq, 1);
});

const LEGACY = JSON.stringify({
  version: 1,
  accounts: {
    ridgeline: {
      token: "IGAAlegacy-token-1234567890abcdef",
      seedHash: sha(SEED),
      adoptedSeeds: ["otherhash"],
      obtainedAt: "2026-11-01T00:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z",
      history: { "2026-11-17": { followers: 100, follows: 5, mediaCount: 9 } },
      insightsCache: { "2026-11-10": { reach: 5, "bad metric": 1 } },
    },
  },
});

function legacyStore(files, options = {}) {
  const fs = makeFs({ [STATE_FILE]: LEGACY, ...files });
  const sleeps = [];
  const clock = { ms: NOW.getTime() };
  const store = createStore({
    dir: STATE_DIR,
    legacyFile: STATE_FILE,
    fs,
    now: () => clock.ms,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.ms += ms;
    },
    ...options,
  });
  return { store, fs, sleeps, clock };
}

test("an empty legacy-import.started marker (crashed importer) is rescued at once through a retry marker", async () => {
  const { store, fs, sleeps } = legacyStore({ [at("legacy-import.started")]: "" });
  await store.ready();
  assert.equal(sleeps.length, 0);
  assert.ok(fs.files.has(at("legacy-import.retry1")));
  assert.ok(fs.files.has(at("legacy-import.done")));
  const view = viewOf({ fs });
  assert.equal(view.current.token, "IGAAlegacy-token-1234567890abcdef");
  assert.deepEqual(view.daily, { "2026-11-10": { reach: 5 } });
});

test("a legacy-import.started marker older than two minutes is rescued but a young one is waited for at most 20 seconds", async () => {
  const old = legacyStore({ [at("legacy-import.started")]: "{\"at\":\"x\"}" });
  old.fs.mtimes.set(at("legacy-import.started"), NOW.getTime() - ORPHAN_MS - 1000);
  await old.store.ready();
  assert.ok(old.fs.files.has(at("legacy-import.done")));
  assert.equal(old.sleeps.length, 0);
  const young = legacyStore({ [at("legacy-import.started")]: "{\"at\":\"x\"}" });
  young.fs.mtimes.set(at("legacy-import.started"), NOW.getTime() - 1000);
  await young.store.ready();
  assert.ok(!young.fs.files.has(at("legacy-import.done")));
  assert.ok(young.clock.ms - NOW.getTime() >= WAIT_MS);
  assert.ok(young.clock.ms - NOW.getTime() < ORPHAN_MS);
});

test("importer retries are numbered, wait for a young retry and stop after the maximum", async () => {
  const second = legacyStore({ [at("legacy-import.started")]: "{}", [at("legacy-import.retry1")]: "{}" });
  second.fs.mtimes.set(at("legacy-import.started"), NOW.getTime() - 9 * ORPHAN_MS);
  second.fs.mtimes.set(at("legacy-import.retry1"), NOW.getTime() - ORPHAN_MS - 1000);
  await second.store.ready();
  assert.ok(second.fs.files.has(at("legacy-import.retry2")));
  assert.ok(second.fs.files.has(at("legacy-import.done")));
  const busy = legacyStore({ [at("legacy-import.started")]: "{}", [at("legacy-import.retry1")]: "{}" });
  busy.fs.mtimes.set(at("legacy-import.started"), NOW.getTime() - 9 * ORPHAN_MS);
  busy.fs.mtimes.set(at("legacy-import.retry1"), NOW.getTime() - 1000);
  await busy.store.ready();
  assert.ok(!busy.fs.files.has(at("legacy-import.retry2")));
  const files = { [at("legacy-import.started")]: "" };
  for (let attempt = 1; attempt <= IMPORT_RETRIES; attempt++) files[at(`legacy-import.retry${attempt}`)] = "";
  const exhausted = legacyStore(files);
  await exhausted.store.ready();
  assert.ok(!exhausted.fs.files.has(at(`legacy-import.retry${IMPORT_RETRIES + 1}`)));
  assert.ok(!exhausted.fs.files.has(at("legacy-import.done")));
});

test("the import is idempotent: a second run keeps the token, never clobbers newer history and adds nothing", async () => {
  const first = legacyStore({});
  await first.store.ready();
  const fs = first.fs;
  fs.files.set(at("history", "ridgeline", "2026-11-17.json"), JSON.stringify({ followers: 999, follows: 1, mediaCount: 1 }));
  fs.files.delete(at("legacy-import.done"));
  fs.files.set(at("legacy-import.retry1"), "");
  fs.files.delete(at("legacy-import.started"));
  const again = createStore({ dir: STATE_DIR, legacyFile: STATE_FILE, fs, now: () => NOW.getTime(), sleep: async () => {} });
  await again.ready();
  const view = viewOf({ fs });
  assert.equal(view.tokens.length, 1);
  assert.equal(view.history["2026-11-17"].followers, 999);
  assert.ok(fs.files.has(at("legacy-import.done")));
});

test("until the import is done an env seed that the legacy file lists as seen is never adopted", async () => {
  const young = makeContext(healthyRoute, { files: { [STATE_FILE]: LEGACY, [at("legacy-import.started")]: "{\"at\":\"x\"}" }, legacyStateFile: STATE_FILE, store: { sleep: async () => {} } });
  young.fs.mtimes.set(at("legacy-import.started"), NOW.getTime() - 1000);
  assert.equal(await young.store.legacySeedPending(sha(SEED)), true);
  assert.equal(await young.store.legacySeedPending(sha(SEED_B)), false);
  await assert.rejects(young.tokens.ensureFresh(account), /no Instagram token is available/);
  assert.ok(!young.fs.files.has(at("seeds", "ridgeline", sha(SEED))));
  const fresh = await young.tokens.ensureFresh(accountB).catch(() => null);
  assert.equal(fresh?.token, SEED_B);
  const done = legacyStore({});
  await done.store.ready();
  assert.equal(await done.store.legacySeedPending(sha(SEED)), false);
});

test("the legacy gate ignores a missing or broken legacy file and is off without compat mode", async () => {
  const plain = makeContext(healthyRoute);
  assert.equal(await plain.store.legacySeedPending(sha(SEED)), false);
  const broken = legacyStore({ [STATE_FILE]: "{broken", [at("legacy-import.started")]: "{\"at\":\"x\"}" });
  broken.fs.mtimes.set(at("legacy-import.started"), NOW.getTime() - 1000);
  await broken.store.ready();
  assert.equal(await broken.store.legacySeedPending(sha(SEED)), false);
});

test("a legacy token is imported at seq 1 and a newly adopted seed goes on top", async () => {
  const ctx = makeContext(healthyRoute, { files: { [STATE_FILE]: LEGACY }, legacyStateFile: STATE_FILE });
  const session = await ctx.tokens.ensureFresh(accountB);
  assert.equal(session.seq, 2);
  assert.equal(session.token, SEED_B);
  assert.equal(viewOf(ctx).tokens[0].token, "IGAAlegacy-token-1234567890abcdef");
  const same = await ctx.tokens.ensureFresh(account);
  assert.equal(same.seq, 2);
});
