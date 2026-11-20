import { test } from "node:test";
import assert from "node:assert/strict";
import { credentialFor, EXPIRING_MS, REFRESH_MIN_AGE_MS, REFRESH_RETRY_MS, REFRESH_WINDOW_MS, TokenExpiredError } from "../src/token.js";
import {
  ACCOUNTS,
  healthyRoute,
  igFail,
  json,
  makeContext,
  NOW,
  REFRESHED,
  SEED,
  SEED_B,
  seededState,
  sha,
  STATE_FILE,
  STATE_TOKEN,
  stateOf,
  validState,
} from "./helpers.js";

const DAY = 86400000;
const HOUR = 3600000;
const account = ACCOUNTS[0];

function iso(offsetMs) {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}

function stateWith({ ageMs, remainingMs, token = STATE_TOKEN, seed = SEED, extra = {} }) {
  return seededState({
    ridgeline: {
      token,
      seedHash: sha(seed),
      adoptedSeeds: [sha(seed)],
      obtainedAt: iso(-ageMs),
      expiresAt: remainingMs === null ? null : iso(remainingMs),
      expiryKnown: remainingMs !== null,
      history: {},
      ...extra,
    },
  });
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
  assert.equal(credentialFor("garbage", nowMs).state, "expired");
});

test("a seed seen for the first time is used as is: expiry unknown, no refresh before it is 24 hours old", async () => {
  const ctx = makeContext(healthyRoute);
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.token, SEED);
  assert.equal(session.refreshed, false);
  assert.equal(session.expiryKnown, false);
  assert.deepEqual(session.credential, { state: "unknown", expiresAt: null });
  assert.equal(refreshCalls(ctx).length, 0);
  const saved = stateOf(ctx).accounts.ridgeline;
  assert.equal(saved.token, SEED);
  assert.equal(saved.seedHash, sha(SEED));
  assert.deepEqual(saved.adoptedSeeds, [sha(SEED)]);
  assert.equal(saved.obtainedAt, NOW.toISOString());
  assert.equal(saved.expiresAt, null);
  advance(ctx, 23 * HOUR);
  await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 0);
});

test("the seed age is measured from first sight: after 24 hours the refresh gives the exact expiry", async () => {
  const ctx = makeContext(healthyRoute);
  await ctx.tokens.ensureFresh(account);
  advance(ctx, REFRESH_MIN_AGE_MS + 1000);
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.refreshed, true);
  assert.equal(session.token, REFRESHED);
  assert.equal(session.expiryKnown, true);
  assert.equal(session.credential.state, "valid");
  const calls = refreshCalls(ctx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query.grant_type, "ig_refresh_token");
  assert.equal(calls[0].query.access_token, SEED);
  const saved = stateOf(ctx).accounts.ridgeline;
  assert.equal(saved.token, REFRESHED);
  assert.equal(saved.expiresAt, new Date(ctx.clock.now.getTime() + 5184000 * 1000).toISOString());
  assert.equal(saved.obtainedAt, ctx.clock.now.toISOString());
  assert.equal(saved.seedHash, sha(SEED));
  const writes = ctx.fs.ops.filter((op) => op[0] === "writeFile").slice(-1);
  assert.match(writes[0][1], /\.\d+\.[0-9a-f]{8}\.tmp$/);
  assert.ok(![...ctx.fs.files.keys()].some((name) => name.endsWith(".tmp") || name.endsWith(".lock")));
});

test("a refresh that fails for a reason other than an invalid token keeps the expiry unknown and retries at most once per hour", async () => {
  const ctx = makeContext(
    (call) => (call.path === "/refresh_access_token" ? igFail(500, `server error access_token=${SEED}`, { code: 1 }) : healthyRoute(call)),
    { files: stateWith({ ageMs: 2 * DAY, remainingMs: null, token: SEED }) }
  );
  const first = await ctx.tokens.ensureFresh(account);
  assert.deepEqual(first.credential, { state: "unknown", expiresAt: null });
  assert.equal(first.expiryKnown, false);
  assert.equal(first.token, SEED);
  assert.match(first.refreshError, /HTTP 500/);
  assert.ok(!first.refreshError.includes(SEED));
  assert.equal(stateOf(ctx).accounts.ridgeline.expiresAt, null);
  assert.equal(stateOf(ctx).accounts.ridgeline.refreshFailedAt, NOW.toISOString());
  const callsAfterFirst = refreshCalls(ctx).length;
  advance(ctx, 30 * 60 * 1000);
  const throttled = await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, callsAfterFirst);
  assert.match(throttled.refreshError, /HTTP 500/);
  advance(ctx, REFRESH_RETRY_MS);
  await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, callsAfterFirst + 1);
});

test("a retried refresh that succeeds clears the failure bookkeeping", async () => {
  let fail = true;
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" && fail ? igFail(500, "down", { code: 1 }) : healthyRoute(call)), {
    files: stateWith({ ageMs: 2 * DAY, remainingMs: null, token: SEED }),
  });
  await ctx.tokens.ensureFresh(account);
  fail = false;
  advance(ctx, REFRESH_RETRY_MS);
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.refreshed, true);
  assert.equal(session.refreshError, null);
  const saved = stateOf(ctx).accounts.ridgeline;
  assert.equal(saved.refreshFailedAt, null);
  assert.equal(saved.refreshError, null);
});

test("a token older than 24 hours that the API rejects on refresh is stored as expired", async () => {
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" ? igFail(400, "Session has expired", { code: 190 }) : healthyRoute(call)), {
    files: stateWith({ ageMs: 3 * DAY, remainingMs: null, token: SEED }),
  });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.credential.state, "expired");
  assert.equal(stateOf(ctx).accounts.ridgeline.expiresAt, NOW.toISOString());
  await assert.rejects(ctx.tokens.withToken(account, async () => "never"), TokenExpiredError);
  assert.equal(refreshCalls(ctx).length, 1);
});

test("a token younger than 24 hours is never sent to the refresh endpoint, so a rejection cannot mark it expired", async () => {
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" ? igFail(400, "Session has expired", { code: 190 }) : healthyRoute(call)), {
    files: stateWith({ ageMs: 20 * HOUR, remainingMs: 1 * DAY }),
  });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 0);
  assert.equal(session.credential.state, "expiring");
  assert.equal(stateOf(ctx).accounts.ridgeline.expiresAt, iso(1 * DAY));
});

test("refresh rule: no refresh while the token is not older than 24 hours", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: REFRESH_MIN_AGE_MS, remainingMs: 5 * DAY }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.refreshed, false);
  assert.equal(refreshCalls(ctx).length, 0);
  assert.equal(session.token, STATE_TOKEN);
  assert.ok(!ctx.fs.ops.some((op) => op[0] === "writeFile"));
});

test("refresh rule: no refresh when the expiry is more than 20 days away", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 10 * DAY, remainingMs: REFRESH_WINDOW_MS + 1000 }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.refreshed, false);
  assert.equal(refreshCalls(ctx).length, 0);
});

test("refresh rule: older than 24 hours and expiring within 20 days refreshes with the state token", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: REFRESH_MIN_AGE_MS + 1000, remainingMs: REFRESH_WINDOW_MS }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.refreshed, true);
  assert.equal(refreshCalls(ctx)[0].query.access_token, STATE_TOKEN);
  const saved = stateOf(ctx).accounts.ridgeline;
  assert.equal(saved.token, REFRESHED);
  assert.equal(saved.obtainedAt, NOW.toISOString());
  assert.equal(saved.expiresAt, iso(5184000 * 1000));
  assert.equal(saved.seedHash, sha(SEED));
});

test("refresh uses the injected clock: a refreshed token is not refreshed again a day later", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 30 * DAY, remainingMs: 10 * DAY }) });
  await ctx.tokens.ensureFresh(account);
  advance(ctx, 12 * HOUR);
  await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 1);
  advance(ctx, 41 * DAY);
  await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 2);
  assert.equal(refreshCalls(ctx)[1].query.access_token, REFRESHED);
});

test("a failed refresh of a token with a known expiry keeps it, reports a redacted error and does not expire it", async () => {
  const ctx = makeContext(
    (call) => (call.path === "/refresh_access_token" ? igFail(500, `server error for access_token=${STATE_TOKEN}`, { code: 1 }) : healthyRoute(call)),
    { files: stateWith({ ageMs: 40 * DAY, remainingMs: 5 * DAY }) }
  );
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.refreshed, false);
  assert.equal(session.token, STATE_TOKEN);
  assert.equal(session.credential.state, "expiring");
  assert.match(session.refreshError, /HTTP 500/);
  assert.ok(!session.refreshError.includes(STATE_TOKEN));
  assert.ok(!ctx.fs.files.get(STATE_FILE).includes(`access_token=${STATE_TOKEN}`));
});

test("a refresh answered with an incomplete body is a failed refresh", async () => {
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" ? json({ token_type: "bearer" }) : healthyRoute(call)), {
    files: stateWith({ ageMs: 40 * DAY, remainingMs: 5 * DAY }),
  });
  const session = await ctx.tokens.ensureFresh(account);
  assert.match(session.refreshError, /incomplete/);
  assert.equal(session.token, STATE_TOKEN);
});

test("a state entry without a first-seen date is stamped now instead of refreshed", async () => {
  const ctx = makeContext(healthyRoute, {
    files: seededState({ ridgeline: { token: STATE_TOKEN, seedHash: sha(SEED), obtainedAt: null, expiresAt: iso(30 * DAY) } }),
  });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.refreshed, false);
  assert.equal(stateOf(ctx).accounts.ridgeline.obtainedAt, NOW.toISOString());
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
    assert.ok(!error.message.includes(STATE_TOKEN));
    assert.equal(error.account, "ridgeline");
    return true;
  });
});

test("precedence: the state token wins while it derives from the current env seed", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.token, STATE_TOKEN);
});

test("precedence: a different env seed does not replace a valid state token and is not adopted", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }) });
  const session = await ctx.tokens.ensureFresh({ ...account, seedToken: SEED_B });
  assert.equal(session.token, STATE_TOKEN);
  const saved = stateOf(ctx).accounts.ridgeline;
  assert.equal(saved.token, STATE_TOKEN);
  assert.equal(saved.seedHash, sha(SEED));
  assert.deepEqual(saved.adoptedSeeds, [sha(SEED)]);
  assert.equal(refreshCalls(ctx).length, 0);
});

test("precedence: a state without a token takes the env seed", async () => {
  const ctx = makeContext(healthyRoute, { files: seededState({ ridgeline: { history: { "2026-11-01": { followers: 1, follows: 1, mediaCount: 1 } } } }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.token, SEED);
  const saved = stateOf(ctx).accounts.ridgeline;
  assert.equal(saved.token, SEED);
  assert.equal(saved.history["2026-11-01"].followers, 1);
});

test("precedence: a new env seed replaces a state token that is expired", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 61 * DAY, remainingMs: -DAY }) });
  const session = await ctx.tokens.ensureFresh({ ...account, seedToken: SEED_B });
  assert.equal(session.token, SEED_B);
  const saved = stateOf(ctx).accounts.ridgeline;
  assert.equal(saved.token, SEED_B);
  assert.equal(saved.seedHash, sha(SEED_B));
  assert.deepEqual(saved.adoptedSeeds, [sha(SEED), sha(SEED_B)]);
  assert.equal(saved.expiresAt, null);
  assert.equal(saved.obtainedAt, NOW.toISOString());
});

test("precedence: a seed that was adopted before never overrides again, so two stale configs cannot flip the token", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 61 * DAY, remainingMs: -DAY }) });
  const other = { ...account, seedToken: SEED_B };
  await ctx.tokens.ensureFresh(other);
  await ctx.tokens.invalidate(other, SEED_B);
  const back = await ctx.tokens.ensureFresh(account);
  assert.equal(back.credential.state, "expired");
  assert.equal(stateOf(ctx).accounts.ridgeline.token, SEED_B);
  assert.equal(stateOf(ctx).accounts.ridgeline.seedHash, sha(SEED_B));
});

test("precedence: a seed explicitly marked as newer replaces a valid state token once", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }) });
  const forced = { ...account, seedToken: SEED_B, forceSeed: true };
  const session = await ctx.tokens.ensureFresh(forced);
  assert.equal(session.token, SEED_B);
  assert.equal(stateOf(ctx).accounts.ridgeline.seedHash, sha(SEED_B));
  const again = await ctx.tokens.ensureFresh({ ...account, forceSeed: true });
  assert.equal(again.token, SEED_B);
  assert.equal(stateOf(ctx).accounts.ridgeline.seedHash, sha(SEED_B));
});

test("invalidate only expires the token that failed and leaves a newer one alone", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }) });
  const stale = await ctx.tokens.invalidate(account, "IGAAolder-token-1234567890abcdef");
  assert.deepEqual(stale, { expired: false, expiresAt: NOW.toISOString(), replacement: STATE_TOKEN });
  assert.equal(stateOf(ctx).accounts.ridgeline.expiresAt, iso(40 * DAY));
  const hit = await ctx.tokens.invalidate(account, STATE_TOKEN);
  assert.equal(hit.expired, true);
  assert.equal(stateOf(ctx).accounts.ridgeline.expiresAt, NOW.toISOString());
  const empty = makeContext(healthyRoute);
  assert.deepEqual(await empty.tokens.invalidate(account, "x"), { expired: false, expiresAt: NOW.toISOString(), replacement: null });
});

test("withToken turns an API token error on the current token into an expired state and persists it", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }) });
  await assert.rejects(
    ctx.tokens.withToken(account, async (token, session) => {
      assert.equal(token, STATE_TOKEN);
      assert.equal(session.credential.state, "valid");
      throw Object.assign(new Error("Session has expired"), { expiredToken: true });
    }),
    (error) => error instanceof TokenExpiredError && error.expiresAt === NOW.toISOString()
  );
  assert.equal(stateOf(ctx).accounts.ridgeline.expiresAt, NOW.toISOString());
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
  const first = makeContext(route, { files, sharedFiles, clock });
  const second = makeContext(route, { sharedFiles, clock });
  return { first, second, sharedFiles, clock };
}

test("S1: a refresh in flight in one process does not lose what another process records meanwhile", async () => {
  const gate = deferred();
  const route = (call) => {
    if (call.path === "/refresh_access_token") return gate.promise.then(() => json({ access_token: "IGAAtokenA-1234567890abcdef", expires_in: 5184000 }));
    return healthyRoute(call);
  };
  const { first: A, second: B, sharedFiles } = pair(route, stateWith({ ageMs: 50 * DAY, remainingMs: 10 * DAY, extra: { history: { "2026-11-17": { followers: 100, follows: 1, mediaCount: 5 } } } }));
  const aRun = A.tokens.ensureFresh(account);
  await wait(20);
  let bDone = false;
  const bRun = B.store
    .transaction(async (state, dirty) => {
      state.accounts.ridgeline.history["2026-11-18"] = { followers: 111, follows: 1, mediaCount: 6 };
      dirty();
    })
    .then(() => {
      bDone = true;
    });
  await wait(20);
  assert.equal(bDone, false);
  assert.ok(!B.fs.ops.some((op) => op[0] === "readFile"));
  gate.resolve();
  await Promise.all([aRun, bRun]);
  const saved = JSON.parse(sharedFiles.get(STATE_FILE)).accounts.ridgeline;
  assert.equal(saved.token, "IGAAtokenA-1234567890abcdef");
  assert.deepEqual(Object.keys(saved.history).sort(), ["2026-11-17", "2026-11-18"]);
});

test("S1b: two processes that both find the token due refresh it once and share the result", async () => {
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
  const bRun = B.tokens.ensureFresh(account);
  await wait(20);
  gate.resolve();
  const [a, b] = await Promise.all([aRun, bRun]);
  assert.equal(refreshes, 1);
  assert.equal(a.token, REFRESHED);
  assert.equal(b.token, REFRESHED);
  assert.equal(a.refreshed, true);
  assert.equal(b.refreshed, false);
});

test("S2: a process holding an old token that gets rejected never expires the newer token another process stored", async () => {
  const gate = deferred();
  const route = (call) => {
    if (call.path === "/refresh_access_token") return json({ access_token: "IGAAtoken1-1234567890abcdef", expires_in: 5184000 });
    return healthyRoute(call);
  };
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
  const stored = JSON.parse(sharedFiles.get(STATE_FILE));
  stored.accounts.ridgeline.obtainedAt = iso(-50 * DAY);
  stored.accounts.ridgeline.expiresAt = iso(10 * DAY);
  sharedFiles.set(STATE_FILE, JSON.stringify(stored));
  const b = await B.tokens.ensureFresh(account);
  assert.equal(b.refreshed, true);
  assert.equal(b.token, "IGAAtoken1-1234567890abcdef");
  gate.resolve();
  assert.equal(await aCall, "ok with IGAAtoken1-1234567890abcdef");
  assert.deepEqual(seen, [STATE_TOKEN, "IGAAtoken1-1234567890abcdef"]);
  const saved = JSON.parse(sharedFiles.get(STATE_FILE)).accounts.ridgeline;
  assert.equal(saved.token, "IGAAtoken1-1234567890abcdef");
  assert.equal(saved.expiresAt, new Date(NOW.getTime() + 5184000 * 1000).toISOString());
  const next = await B.tokens.ensureFresh(account);
  assert.equal(next.credential.state, "valid");
});

test("S2b: if the replacement token is rejected too, it is the one that gets expired", async () => {
  const route = (call) => (call.path === "/refresh_access_token" ? json({ access_token: "IGAAtoken1-1234567890abcdef", expires_in: 5184000 }) : healthyRoute(call));
  const { first: A, second: B, sharedFiles } = pair(route, stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }));
  const calls = [];
  await assert.rejects(
    A.tokens.withToken(account, async (token) => {
      calls.push(token);
      if (calls.length === 1) {
        const stored = JSON.parse(sharedFiles.get(STATE_FILE));
        stored.accounts.ridgeline.token = "IGAAtoken1-1234567890abcdef";
        sharedFiles.set(STATE_FILE, JSON.stringify(stored));
      }
      throw Object.assign(new Error("rejected"), { expiredToken: true });
    }),
    TokenExpiredError
  );
  assert.deepEqual(calls, [STATE_TOKEN, "IGAAtoken1-1234567890abcdef"]);
  assert.equal(JSON.parse(sharedFiles.get(STATE_FILE)).accounts.ridgeline.expiresAt, NOW.toISOString());
  assert.ok(B);
});

test("S2c: a replacement that changes again after the retry stops the retries", async () => {
  const { first: A, sharedFiles } = pair(healthyRoute, stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }));
  let round = 0;
  await assert.rejects(
    A.tokens.withToken(account, async () => {
      round += 1;
      const stored = JSON.parse(sharedFiles.get(STATE_FILE));
      stored.accounts.ridgeline.token = `IGAAtoken${round}-1234567890abcdef`;
      sharedFiles.set(STATE_FILE, JSON.stringify(stored));
      throw Object.assign(new Error("rejected"), { expiredToken: true });
    }),
    TokenExpiredError
  );
  assert.equal(round, 2);
});

test("S3: processes started with different env seeds converge on one token instead of flipping it", async () => {
  const OLD = "IGAAold-seed-1234567890abcdef";
  const NEW = "IGAAnew-seed-1234567890abcdef";
  let refreshTokens = [];
  const route = (call) => {
    if (call.path === "/refresh_access_token") {
      const used = call.query.access_token;
      refreshTokens.push(used);
      if (used === OLD) return igFail(400, "Session has expired", { code: 190 });
      return json({ access_token: `IGAArot-${refreshTokens.length}-1234567890abcdef`, expires_in: 5184000 });
    }
    return healthyRoute(call);
  };
  const clock = { now: NOW };
  const sharedFiles = new Map();
  const p1 = makeContext(route, { accounts: [{ ...account, seedToken: OLD }], sharedFiles, clock });
  const p2 = makeContext(route, { accounts: [{ ...account, seedToken: NEW }], sharedFiles, clock });
  const stored = [];
  for (let round = 0; round < 3; round++) {
    const second = await p2.tokens.ensureFresh(p2.config.accounts[0]);
    const first = await p1.tokens.ensureFresh(p1.config.accounts[0]);
    stored.push(JSON.parse(sharedFiles.get(STATE_FILE)).accounts.ridgeline.token);
    assert.notEqual(second.credential.state, "expired");
    assert.notEqual(first.credential.state, "expired");
    assert.equal(first.token, second.token);
    advance(p1, 2 * DAY);
  }
  assert.ok(!refreshTokens.includes(OLD));
  assert.ok(stored.every((token) => token === NEW || token.startsWith("IGAArot-")));
  assert.equal(JSON.parse(sharedFiles.get(STATE_FILE)).accounts.ridgeline.seedHash, sha(NEW));
});

test("S4: processes sharing the state file use distinct tmp names and leave nothing behind", async () => {
  const { first: A, second: B, sharedFiles } = pair(healthyRoute, validState());
  await Promise.all([
    A.store.transaction(async (state, dirty) => {
      state.accounts.ridgeline.history["2026-11-01"] = { followers: 1, follows: 1, mediaCount: 1 };
      dirty();
    }),
    B.store.transaction(async (state, dirty) => {
      state.accounts.ridgeline.history["2026-11-02"] = { followers: 2, follows: 2, mediaCount: 2 };
      dirty();
    }),
  ]);
  const temps = [...A.fs.ops, ...B.fs.ops].filter((op) => op[0] === "writeFile" && op[1].endsWith(".tmp")).map((op) => op[1]);
  assert.equal(temps.length, 2);
  assert.notEqual(temps[0], temps[1]);
  assert.deepEqual(Object.keys(JSON.parse(sharedFiles.get(STATE_FILE)).accounts.ridgeline.history).sort(), ["2026-11-01", "2026-11-02"]);
  assert.ok(![...sharedFiles.keys()].some((name) => name.endsWith(".tmp") || name.endsWith(".lock")));
});
