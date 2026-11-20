import { test } from "node:test";
import assert from "node:assert/strict";
import { ORPHAN_MS } from "../src/store.js";
import { CLAIM_DEAD_MS, SEED_RETRIES } from "../src/token.js";
import { collectSourceHealth } from "../src/source.js";
import {
  ACCOUNTS,
  at,
  healthyRoute,
  json,
  makeContext,
  NOW,
  REFRESHED,
  SEED,
  SEED_B,
  seedMarker,
  sha,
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
