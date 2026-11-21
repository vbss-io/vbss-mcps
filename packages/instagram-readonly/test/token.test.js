import { test } from "node:test";
import assert from "node:assert/strict";
import { CLAIM_DEAD_MS, credentialFor, EXPIRING_MS, REFRESH_MIN_AGE_MS, REFRESH_RETRY_MS, REFRESH_WINDOW_MS, TokenExpiredError } from "../src/token.js";
import {
  ACCOUNTS,
  at,
  healthyRoute,
  igFail,
  json,
  makeContext,
  NOW,
  REFRESHED,
  SEED,
  SEED_B,
  seedMarker,
  sha,
  STATE_TOKEN,
  tokenFile,
  validState,
  viewOf,
} from "./helpers.js";

const DAY = 86400000;
const HOUR = 3600000;
const account = ACCOUNTS[0];
const accountB = { ...account, seedToken: SEED_B };

function iso(offsetMs) {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}

function stateWith({ ageMs, remainingMs, token = STATE_TOKEN, seed = SEED, seq = 1, source = "refresh" }) {
  return { ...tokenFile({ seq, token, ageMs, remainingMs, source }), ...seedMarker({ seed, seq }) };
}

function refreshCalls(ctx) {
  return ctx.calls.filter((call) => call.path === "/refresh_access_token");
}

function advance(ctx, ms) {
  ctx.clock.now = new Date(ctx.clock.now.getTime() + ms);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("credentialFor classifies unknown, valid, expiring and expired", () => {
  const nowMs = NOW.getTime();
  assert.deepEqual(credentialFor(null, nowMs), { state: "unknown", expiresAt: null });
  assert.equal(credentialFor(iso(30 * DAY), nowMs).state, "valid");
  assert.equal(credentialFor(iso(EXPIRING_MS), nowMs).state, "expiring");
  assert.equal(credentialFor(iso(1000), nowMs).state, "expiring");
  assert.equal(credentialFor(iso(0), nowMs).state, "expired");
  assert.deepEqual(credentialFor("garbage", nowMs), { state: "unknown", expiresAt: null });
  assert.deepEqual(credentialFor(7, nowMs), { state: "unknown", expiresAt: null });
});

test("a seed seen for the first time is adopted as token 1 with an unknown expiry and is not refreshed before 24 hours", async () => {
  const ctx = makeContext(healthyRoute);
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.token, SEED);
  assert.equal(session.seq, 1);
  assert.equal(session.refreshed, false);
  assert.equal(session.expiryKnown, false);
  assert.deepEqual(session.credential, { state: "unknown", expiresAt: null });
  assert.equal(refreshCalls(ctx).length, 0);
  const view = viewOf(ctx);
  assert.equal(view.tokens.length, 1);
  assert.deepEqual(
    { source: view.current.source, fromSeq: view.current.fromSeq, expiresAt: view.current.expiresAt, obtainedAt: view.current.obtainedAt, tokenHash: view.current.tokenHash },
    { source: "seed", fromSeq: null, expiresAt: null, obtainedAt: NOW.toISOString(), tokenHash: sha(SEED) }
  );
  assert.deepEqual(view.seeds, [sha(SEED)]);
  assert.deepEqual(JSON.parse(ctx.fs.files.get(at("seeds", "ridgeline", sha(SEED)))).seq, 1);
  advance(ctx, 23 * HOUR);
  await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 0);
});

test("the seed age counts from first sight: after 24 hours one refresh adds token 2 and never rewrites token 1", async () => {
  const ctx = makeContext(healthyRoute);
  await ctx.tokens.ensureFresh(account);
  const before = ctx.fs.files.get(at("tokens", "ridgeline", "000001.json"));
  advance(ctx, REFRESH_MIN_AGE_MS + 1000);
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.refreshed, true);
  assert.equal(session.token, REFRESHED);
  assert.equal(session.seq, 2);
  assert.equal(session.expiryKnown, true);
  assert.equal(session.credential.state, "valid");
  const calls = refreshCalls(ctx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query.grant_type, "ig_refresh_token");
  assert.equal(calls[0].query.access_token, SEED);
  const view = viewOf(ctx);
  assert.equal(view.tokens.length, 2);
  assert.equal(ctx.fs.files.get(at("tokens", "ridgeline", "000001.json")), before);
  assert.deepEqual({ source: view.current.source, fromSeq: view.current.fromSeq }, { source: "refresh", fromSeq: 1 });
  assert.equal(view.current.expiresAt, new Date(ctx.clock.now.getTime() + 5184000 * 1000).toISOString());
  assert.deepEqual(view.refresh, ["1"]);
  assert.ok(![...ctx.fs.files.keys()].some((name) => name.endsWith(".tmp")));
  const again = await ctx.tokens.ensureFresh(account);
  assert.equal(again.seq, 2);
  assert.equal(refreshCalls(ctx).length, 1);
});

test("a refresh that fails for a reason other than an invalid token keeps the expiry unknown and is retried at most once per hour", async () => {
  let fail = true;
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" && fail ? igFail(500, `server error access_token=${SEED}`, { code: 1 }) : healthyRoute(call)), {
    files: stateWith({ ageMs: 2 * DAY, remainingMs: null, token: SEED, source: "seed" }),
  });
  const first = await ctx.tokens.ensureFresh(account);
  assert.deepEqual(first.credential, { state: "unknown", expiresAt: null });
  assert.equal(first.expiryKnown, false);
  assert.equal(first.token, SEED);
  assert.match(first.refreshError, /instagram error 500/);
  assert.ok(!first.refreshError.includes(SEED));
  const marker = JSON.parse(ctx.fs.files.get(at("refresh", "ridgeline", "1.failed")));
  assert.equal(marker.attempt, 0);
  assert.ok(!JSON.stringify(marker).includes(SEED));
  assert.equal(refreshCalls(ctx).length, 1);
  advance(ctx, 30 * 60 * 1000);
  const throttled = await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 1);
  assert.match(throttled.refreshError, /instagram error 500/);
  advance(ctx, REFRESH_RETRY_MS);
  fail = false;
  const retried = await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 2);
  assert.equal(retried.refreshed, true);
  assert.equal(retried.refreshError, null);
  assert.deepEqual(viewOf(ctx).refresh, ["1", "1.failed", "1.retry1"]);
});

test("a second failed attempt is claimed under a numbered retry name", async () => {
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" ? igFail(500, "down", { code: 1 }) : healthyRoute(call)), {
    files: stateWith({ ageMs: 2 * DAY, remainingMs: null, token: SEED, source: "seed" }),
  });
  await ctx.tokens.ensureFresh(account);
  advance(ctx, REFRESH_RETRY_MS + 1000);
  await ctx.tokens.ensureFresh(account);
  advance(ctx, REFRESH_RETRY_MS + 1000);
  await ctx.tokens.ensureFresh(account);
  assert.deepEqual(viewOf(ctx).refresh, ["1", "1.failed", "1.retry1", "1.retry2"]);
  assert.equal(refreshCalls(ctx).length, 3);
});

test("a claim whose winner died is retried once after two minutes and a young claim is waited for", async () => {
  const dead = makeContext(healthyRoute, { files: { ...stateWith({ ageMs: 50 * DAY, remainingMs: 10 * DAY }), [at("refresh", "ridgeline", "1")]: "{}" } });
  dead.fs.mtimes.set(at("refresh", "ridgeline", "1"), NOW.getTime() - CLAIM_DEAD_MS - 1000);
  const session = await dead.tokens.ensureFresh(account);
  assert.equal(session.refreshed, true);
  assert.equal(refreshCalls(dead).length, 1);
  assert.deepEqual(viewOf(dead).refresh, ["1", "1.retry1"]);
  const young = makeContext(healthyRoute, { files: { ...stateWith({ ageMs: 50 * DAY, remainingMs: 10 * DAY }), [at("refresh", "ridgeline", "1")]: "{}" } });
  young.fs.mtimes.set(at("refresh", "ridgeline", "1"), NOW.getTime() - 30000);
  const waited = await young.tokens.ensureFresh(account);
  assert.equal(waited.refreshed, false);
  assert.equal(waited.token, STATE_TOKEN);
  assert.equal(waited.refreshError, null);
  assert.equal(refreshCalls(young).length, 0);
});

test("a token older than 24 hours that the API rejects on refresh is marked invalid", async () => {
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" ? igFail(400, "Session has expired", { code: 190 }) : healthyRoute(call)), {
    files: stateWith({ ageMs: 3 * DAY, remainingMs: null, token: SEED, source: "seed" }),
  });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.credential.state, "expired");
  assert.deepEqual(viewOf(ctx).invalid, [1]);
  assert.equal(session.refreshError, null);
  await assert.rejects(ctx.tokens.withToken(account, async () => "never"), TokenExpiredError);
  assert.equal(refreshCalls(ctx).length, 1);
});

test("a token younger than 24 hours is never sent to the refresh endpoint, even close to expiry", async () => {
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" ? igFail(400, "Session has expired", { code: 190 }) : healthyRoute(call)), {
    files: stateWith({ ageMs: 20 * HOUR, remainingMs: 1 * DAY }),
  });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 0);
  assert.equal(session.credential.state, "expiring");
  assert.deepEqual(viewOf(ctx).invalid, []);
});

test("refresh rule: exactly 24 hours old is not refreshed", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: REFRESH_MIN_AGE_MS, remainingMs: 5 * DAY }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.refreshed, false);
  assert.equal(refreshCalls(ctx).length, 0);
  assert.equal(session.token, STATE_TOKEN);
});

test("refresh rule: no refresh when the expiry is more than 20 days away", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 10 * DAY, remainingMs: REFRESH_WINDOW_MS + 1000 }) });
  await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 0);
});

test("refresh rule: older than 24 hours and expiring within 20 days refreshes with the current token", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: REFRESH_MIN_AGE_MS + 1000, remainingMs: REFRESH_WINDOW_MS }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.refreshed, true);
  assert.equal(refreshCalls(ctx)[0].query.access_token, STATE_TOKEN);
  assert.equal(viewOf(ctx).current.expiresAt, iso(5184000 * 1000));
});

test("refresh uses the injected clock: a refreshed token is not refreshed again a day later but is 40 days on", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 30 * DAY, remainingMs: 10 * DAY }) });
  await ctx.tokens.ensureFresh(account);
  advance(ctx, 12 * HOUR);
  await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 1);
  advance(ctx, 41 * DAY);
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 2);
  assert.equal(refreshCalls(ctx)[1].query.access_token, REFRESHED);
  assert.equal(session.seq, 3);
});

test("a refresh answered with an incomplete body is a failed attempt", async () => {
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" ? json({ token_type: "bearer" }) : healthyRoute(call)), {
    files: stateWith({ ageMs: 40 * DAY, remainingMs: 5 * DAY }),
  });
  const session = await ctx.tokens.ensureFresh(account);
  assert.match(session.refreshError, /incomplete/);
  assert.equal(session.token, STATE_TOKEN);
  assert.equal(session.credential.state, "expiring");
});

test("an expired token is not refreshed and withToken reports how to fix it", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 61 * DAY, remainingMs: -DAY }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.credential.state, "expired");
  assert.equal(refreshCalls(ctx).length, 0);
  await assert.rejects(ctx.tokens.withToken(account, async () => "never"), (error) => {
    assert.ok(error instanceof TokenExpiredError);
    assert.match(error.message, /generate a new token/);
    assert.match(error.message, /INSTAGRAM_RIDGELINE_TOKEN/);
    assert.match(error.message, /restart/);
    assert.ok(!error.message.includes(STATE_TOKEN));
    assert.equal(error.account, "ridgeline");
    return true;
  });
});

test("seeds: a seed that was already seen is never adopted again, so a stale config cannot flip the token", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.token, STATE_TOKEN);
  assert.equal(viewOf(ctx).tokens.length, 1);
  const marker = JSON.parse(ctx.fs.files.get(at("seeds", "ridgeline", sha(SEED))));
  assert.equal(marker.seq, 1);
});

test("seeds: a new unseen seed is adopted once on top of the chain and the old seed does not flip it back", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }) });
  const fresh = await ctx.tokens.ensureFresh(accountB);
  assert.equal(fresh.token, SEED_B);
  assert.equal(fresh.seq, 2);
  const view = viewOf(ctx);
  assert.deepEqual(view.tokens.map((token) => token.source), ["refresh", "seed"]);
  const repeat = await ctx.tokens.ensureFresh(accountB);
  assert.equal(repeat.seq, 2);
  const otherProcess = makeContext(healthyRoute, { sharedFiles: ctx.fs.files, sharedDirs: ctx.fs.dirs, clock: ctx.clock });
  const stale = await otherProcess.tokens.ensureFresh(account);
  assert.equal(stale.token, SEED_B);
  assert.equal(stale.seq, 2);
  const newer = await otherProcess.tokens.ensureFresh(accountB);
  assert.equal(newer.seq, 2);
  assert.equal(viewOf(ctx).tokens.length, 2);
  assert.equal(viewOf(ctx).seeds.length, 2);
});

test("seeds: a seed marker whose adopter died before creating the token is rescued after two minutes", async () => {
  const marker = at("seeds", "ridgeline", sha(SEED));
  const young = makeContext(healthyRoute, { files: { [marker]: JSON.stringify({ at: NOW.toISOString() }) }, store: { sleep: async () => {} } });
  young.fs.mtimes.set(marker, NOW.getTime() - 30000);
  await assert.rejects(young.tokens.ensureFresh(account), /no Instagram token is available/);
  const dead = makeContext(healthyRoute, { files: { [marker]: JSON.stringify({ at: NOW.toISOString() }) } });
  dead.fs.mtimes.set(marker, NOW.getTime() - CLAIM_DEAD_MS - 1000);
  const session = await dead.tokens.ensureFresh(account);
  assert.equal(session.token, SEED);
  assert.ok(dead.fs.files.has(`${marker}.retry1`));
  assert.equal(JSON.parse(dead.fs.files.get(marker)).seq, 1);
});

test("seeds: a process arriving while the adopter is still writing waits for the token", async () => {
  const marker = at("seeds", "ridgeline", sha(SEED));
  let sleeps = 0;
  const ctx = makeContext(healthyRoute, {
    files: { [marker]: JSON.stringify({ at: NOW.toISOString(), seq: 1 }) },
    store: {
      sleep: async () => {
        sleeps += 1;
        if (sleeps === 5) {
          for (const [name, content] of Object.entries(tokenFile({ token: SEED, source: "seed", ageMs: 0, remainingMs: null }))) ctx.fs.files.set(name, content);
        }
      },
    },
  });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.token, SEED);
  assert.ok(sleeps >= 5);
});

test("invalidation only touches the token that failed", async () => {
  const ctx = makeContext(healthyRoute, { files: { ...stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }), ...tokenFile({ seq: 2, token: "IGAAtoken2-1234567890abcdef", ageMs: DAY / 2, remainingMs: 59 * DAY }) } });
  await ctx.tokens.invalidate(account, 1);
  assert.deepEqual(viewOf(ctx).invalid, [1]);
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.seq, 2);
  assert.equal(session.credential.state, "valid");
  await ctx.tokens.invalidate(account, 1);
  assert.deepEqual(viewOf(ctx).invalid, [1]);
});

test("withToken turns an API token error on the current token into an expired credential", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }) });
  await assert.rejects(
    ctx.tokens.withToken(account, async (token, session) => {
      assert.equal(token, STATE_TOKEN);
      assert.equal(session.credential.state, "valid");
      throw Object.assign(new Error("Session has expired"), { expiredToken: true });
    }),
    (error) => error instanceof TokenExpiredError && error.expiresAt === NOW.toISOString()
  );
  assert.deepEqual(viewOf(ctx).invalid, [1]);
  await assert.rejects(ctx.tokens.withToken(account, async () => "never"), TokenExpiredError);
});

test("withToken passes other errors through untouched", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }) });
  await assert.rejects(
    ctx.tokens.withToken(account, async () => {
      throw new Error("plain failure");
    }),
    /plain failure/
  );
  assert.equal(await ctx.tokens.withToken(account, async (token) => token), STATE_TOKEN);
});

function pair(route, files) {
  const clock = { now: NOW };
  const sharedFiles = new Map();
  const sharedDirs = new Set();
  const first = makeContext(route, { files, sharedFiles, sharedDirs, clock });
  const second = makeContext(route, { sharedFiles, sharedDirs, clock });
  return { first, second, sharedFiles, clock };
}

test("a stale 190 from a process holding an old token never invalidates the newer token", async () => {
  const gate = deferred();
  const route = (call) => (call.path === "/refresh_access_token" ? json({ access_token: "IGAAtoken2-1234567890abcdef", expires_in: 5184000 }) : healthyRoute(call));
  const { first: A, second: B, sharedFiles } = pair(route, stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }));
  const seen = [];
  const aCall = A.tokens.withToken(account, async (token) => {
    seen.push(token);
    if (token === STATE_TOKEN) {
      await gate.promise;
      throw Object.assign(new Error("Error validating access token"), { expiredToken: true, code: 190 });
    }
    return `ok with ${token}`;
  });
  await wait(20);
  sharedFiles.set(at("tokens", "ridgeline", "000001.json"), JSON.stringify({ ...JSON.parse(sharedFiles.get(at("tokens", "ridgeline", "000001.json"))), obtainedAt: iso(-50 * DAY), expiresAt: iso(10 * DAY) }));
  const b = await B.tokens.ensureFresh(account);
  assert.equal(b.refreshed, true);
  assert.equal(b.seq, 2);
  gate.resolve();
  assert.equal(await aCall, "ok with IGAAtoken2-1234567890abcdef");
  assert.deepEqual(seen, [STATE_TOKEN, "IGAAtoken2-1234567890abcdef"]);
  assert.deepEqual(viewOf(A).invalid, [1]);
  const next = await B.tokens.ensureFresh(account);
  assert.equal(next.credential.state, "valid");
  assert.equal(next.seq, 2);
});

test("if the newer token is rejected too, it is the one that gets invalidated", async () => {
  const { first: A, sharedFiles } = pair(healthyRoute, { ...stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }), ...tokenFile({ seq: 2, token: "IGAAtoken2-1234567890abcdef", ageMs: HOUR, remainingMs: 59 * DAY }) });
  sharedFiles.delete(at("tokens", "ridgeline", "000002.json"));
  const calls = [];
  await assert.rejects(
    A.tokens.withToken(account, async (token) => {
      calls.push(token);
      if (calls.length === 1) {
        for (const [name, content] of Object.entries(tokenFile({ seq: 2, token: "IGAAtoken2-1234567890abcdef", ageMs: HOUR, remainingMs: 59 * DAY }))) sharedFiles.set(name, content);
      }
      throw Object.assign(new Error("rejected"), { expiredToken: true });
    }),
    TokenExpiredError
  );
  assert.deepEqual(calls, [STATE_TOKEN, "IGAAtoken2-1234567890abcdef"]);
  assert.deepEqual(viewOf(A).invalid, [1, 2]);
});

test("a process that is not allowed to retry because the successor is invalid stops at once", async () => {
  const { first: A, sharedFiles } = pair(healthyRoute, stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }));
  let runs = 0;
  await assert.rejects(
    A.tokens.withToken(account, async () => {
      runs += 1;
      for (const [name, content] of Object.entries(tokenFile({ seq: 2, token: "IGAAtoken2-1234567890abcdef", ageMs: HOUR, remainingMs: 59 * DAY }))) sharedFiles.set(name, content);
      sharedFiles.set(at("invalid", "ridgeline", "2"), "{}");
      throw Object.assign(new Error("rejected"), { expiredToken: true });
    }),
    TokenExpiredError
  );
  assert.equal(runs, 1);
});

test("two processes that find the token due refresh it once and share the result", async () => {
  const gate = deferred();
  let refreshes = 0;
  const route = (call) => {
    if (call.path === "/refresh_access_token") {
      refreshes += 1;
      return gate.promise.then(() => json({ access_token: REFRESHED, expires_in: 5184000 }));
    }
    return healthyRoute(call);
  };
  const { first: A, second: B } = pair(route, stateWith({ ageMs: 50 * DAY, remainingMs: 10 * DAY }));
  const aRun = A.tokens.ensureFresh(account);
  await wait(10);
  const bRun = B.tokens.ensureFresh(account);
  await wait(20);
  gate.resolve();
  const [a, b] = await Promise.all([aRun, bRun]);
  assert.equal(refreshes, 1);
  assert.equal(a.token, REFRESHED);
  assert.equal(b.token, REFRESHED);
  assert.equal(a.refreshed, true);
  assert.equal(b.refreshed, false);
  assert.equal(viewOf(A).tokens.length, 2);
});

test("a loser that finds the successor already there does not claim a dead retry", async () => {
  const route = healthyRoute;
  const { first: A, second: B } = pair(route, stateWith({ ageMs: 50 * DAY, remainingMs: 10 * DAY }));
  await A.tokens.ensureFresh(account);
  advance(A, CLAIM_DEAD_MS + 1000);
  const stale = await B.tokens.ensureFresh(account);
  assert.equal(stale.seq, 2);
  assert.equal(refreshCalls(A).length + refreshCalls(B).length, 1);
});

test("two processes with different unseen seeds both get a token and the highest one wins", async () => {
  const { first: A, second: B } = pair(healthyRoute);
  const [a, b] = await Promise.all([A.tokens.ensureFresh(account), B.tokens.ensureFresh(accountB)]);
  assert.ok([a.seq, b.seq].every((seq) => seq === 1 || seq === 2));
  assert.equal(viewOf(A).tokens.length, 2);
  const viewed = await A.tokens.ensureFresh(account);
  const viewedB = await B.tokens.ensureFresh(accountB);
  assert.equal(viewed.seq, 2);
  assert.equal(viewedB.seq, 2);
  assert.equal(viewed.token, viewedB.token);
});

test("validState helper produces a valid chain", async () => {
  const ctx = makeContext(healthyRoute, { files: validState() });
  assert.equal((await ctx.tokens.ensureFresh(account)).token, STATE_TOKEN);
});
