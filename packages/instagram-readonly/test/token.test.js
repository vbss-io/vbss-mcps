import { test } from "node:test";
import assert from "node:assert/strict";
import { credentialFor, EXPIRING_MS, REFRESH_MIN_AGE_MS, REFRESH_WINDOW_MS, TOKEN_LIFETIME_MS, TokenExpiredError } from "../src/token.js";
import { ACCOUNTS, healthyRoute, igFail, json, makeContext, NOW, REFRESHED, SEED, SEED_B, seededState, sha, stateOf, STATE_FILE } from "./helpers.js";

const STATE_TOKEN = "IGAAstate-token-1234567890abcdef";
const DAY = 86400000;
const account = ACCOUNTS[0];

function iso(offsetMs) {
  return new Date(NOW.getTime() + offsetMs).toISOString();
}

function stateWith({ ageMs, remainingMs, token = STATE_TOKEN, seed = SEED, extra = {} }) {
  return seededState({
    ridgeline: {
      token,
      seedHash: sha(seed),
      obtainedAt: iso(-ageMs),
      expiresAt: iso(remainingMs),
      expiryKnown: true,
      history: {},
      ...extra,
    },
  });
}

function refreshCalls(ctx) {
  return ctx.calls.filter((call) => call.path === "/refresh_access_token");
}

test("credentialFor classifies valid, expiring and expired", () => {
  const nowMs = NOW.getTime();
  assert.equal(credentialFor(iso(30 * DAY), nowMs).state, "valid");
  assert.equal(credentialFor(iso(EXPIRING_MS), nowMs).state, "expiring");
  assert.equal(credentialFor(iso(1000), nowMs).state, "expiring");
  assert.equal(credentialFor(iso(0), nowMs).state, "expired");
  assert.equal(credentialFor("garbage", nowMs).state, "expired");
});

test("a seed seen for the first time is refreshed at once and the rotated token persisted atomically", async () => {
  const ctx = makeContext(healthyRoute);
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.token, REFRESHED);
  assert.equal(session.refreshed, true);
  assert.equal(session.expiryKnown, true);
  assert.equal(session.credential.state, "valid");
  assert.equal(session.credential.expiresAt, iso(5184000 * 1000));
  const calls = refreshCalls(ctx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query.grant_type, "ig_refresh_token");
  assert.equal(calls[0].query.access_token, SEED);
  const saved = stateOf(ctx).accounts.ridgeline;
  assert.equal(saved.token, REFRESHED);
  assert.equal(saved.seedHash, sha(SEED));
  assert.equal(saved.obtainedAt, NOW.toISOString());
  assert.equal(saved.expiryKnown, true);
  const writes = ctx.fs.ops.filter((op) => op[0] === "writeFile" || op[0] === "rename");
  assert.deepEqual(writes.map((op) => op[0]), ["writeFile", "rename"]);
  assert.equal(writes[0][1], `${STATE_FILE}.tmp`);
  assert.ok(!ctx.fs.files.has(`${STATE_FILE}.tmp`));
});

test("a seed too new to refresh keeps the env token with an assumed 60 day expiry and no problem", async () => {
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" ? igFail(400, "token too new", { code: 100 }) : healthyRoute(call)));
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.token, SEED);
  assert.equal(session.refreshed, false);
  assert.equal(session.refreshError, null);
  assert.equal(session.expiryKnown, false);
  assert.equal(session.credential.expiresAt, iso(TOKEN_LIFETIME_MS));
  const saved = stateOf(ctx).accounts.ridgeline;
  assert.equal(saved.token, SEED);
  assert.equal(saved.seedHash, sha(SEED));
  const again = await ctx.tokens.ensureFresh(account);
  assert.equal(again.token, SEED);
  assert.equal(refreshCalls(ctx).length, 1);
});

test("a seed the API reports as invalid is stored as expired", async () => {
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" ? igFail(400, "Session has expired", { code: 190 }) : healthyRoute(call)));
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.credential.state, "expired");
  assert.equal(stateOf(ctx).accounts.ridgeline.expiresAt, NOW.toISOString());
  await assert.rejects(ctx.tokens.withToken(account, async () => "never"), TokenExpiredError);
  assert.equal(ctx.calls.length, 1);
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

test("refresh uses the injected clock: a token refreshed now is not refreshed again a day later", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 30 * DAY, remainingMs: 10 * DAY }) });
  await ctx.tokens.ensureFresh(account);
  ctx.clock.now = new Date(NOW.getTime() + 12 * 3600 * 1000);
  await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 1);
  ctx.clock.now = new Date(NOW.getTime() + 41 * DAY);
  await ctx.tokens.ensureFresh(account);
  assert.equal(refreshCalls(ctx).length, 2);
  assert.equal(refreshCalls(ctx)[1].query.access_token, REFRESHED);
});

test("precedence: the state token wins while it derives from the current env seed", async () => {
  const ctx = makeContext(healthyRoute, { files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY }) });
  const session = await ctx.tokens.ensureFresh(account);
  assert.equal(session.token, STATE_TOKEN);
});

test("precedence: a new env seed replaces the state token", async () => {
  const ctx = makeContext(healthyRoute, {
    accounts: [{ ...account, seedToken: SEED_B }],
    files: stateWith({ ageMs: 5 * DAY, remainingMs: 40 * DAY, seed: SEED }),
  });
  const session = await ctx.tokens.ensureFresh({ ...account, seedToken: SEED_B });
  assert.equal(refreshCalls(ctx)[0].query.access_token, SEED_B);
  assert.equal(session.token, REFRESHED);
  assert.equal(stateOf(ctx).accounts.ridgeline.seedHash, sha(SEED_B));
});

test("a failed refresh keeps the token, reports a redacted error and does not mark it expired", async () => {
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
});

test("a refresh answered with an incomplete body is a failed refresh", async () => {
  const ctx = makeContext((call) => (call.path === "/refresh_access_token" ? json({ token_type: "bearer" }) : healthyRoute(call)), {
    files: stateWith({ ageMs: 40 * DAY, remainingMs: 5 * DAY }),
  });
  const session = await ctx.tokens.ensureFresh(account);
  assert.match(session.refreshError, /incomplete/);
  assert.equal(session.token, STATE_TOKEN);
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

test("withToken turns an API token error into an expired state and persists it", async () => {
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
  await assert.rejects(ctx.tokens.withToken(account, async () => {
    throw new Error("plain failure");
  }), /plain failure/);
  assert.equal(await ctx.tokens.withToken(account, async (token) => token), STATE_TOKEN);
});
