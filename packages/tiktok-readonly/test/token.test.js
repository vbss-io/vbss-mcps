import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKOFF_MS, backoffFor, CLAIM_DEAD_MS, CLAIM_OWN_MS, credentialOf, CredentialError, REFRESH_WAIT_MS, RefreshPendingError } from "../src/token.js";
import { ORPHAN_MS, WAIT_MS } from "../src/store.js";
import {
  ACCESS,
  ACCOUNTS,
  apiFail,
  apiOk,
  at,
  chain,
  CLIENT_KEY,
  CLIENT_SECRET,
  defaultFiles,
  iso,
  makeContext,
  NOW,
  REFRESH,
  ROTATED,
  row,
  sha,
  tokenFail,
  tokenOk,
  viewOf,
} from "./helpers.js";

const account = ACCOUNTS[0];
const MIN = 60000;
const DAY = 86400000;
const NOW_MS = NOW.getTime();

function singleUse() {
  const used = new Set();
  const issued = [];
  const route = (call) => {
    if (call.path !== "/v2/oauth/token/") {
      return apiOk({ user: { follower_count: 1, following_count: 1, likes_count: 1, video_count: 1 } });
    }
    const token = call.form.refresh_token;
    if (used.has(token)) return tokenFail(400, "invalid_grant", `refresh token ${token} was already used`);
    used.add(token);
    const n = issued.length + 1;
    issued.push({ used: token, access: `act.fresh-${n}-aaaaaaaa`, refresh: `rft.rotation-${n}-bbbbbbbb` });
    return tokenOk({ access_token: `act.fresh-${n}-aaaaaaaa`, refresh_token: `rft.rotation-${n}-bbbbbbbb` });
  };
  return { route, issued };
}

const due = (extra = {}) => row({ accessExpiresAt: iso(NOW_MS + 5 * MIN), ...extra });
const expiredAccess = (extra = {}) => row({ accessExpiresAt: iso(NOW_MS - 1000), ...extra });
const tokenCalls = (ctx) => ctx.calls.filter((call) => call.path === "/v2/oauth/token/");

function stamp(ctx, rel, ageMs) {
  ctx.fs.files.set(at(...rel.split("/")), "{}");
  ctx.fs.mtimes.set(at(...rel.split("/")), ctx.clock.ms - ageMs);
}

test("credentialOf classifies unknown, valid, expiring (under 30 days), expired and invalidated tokens", () => {
  assert.deepEqual(credentialOf(null, NOW_MS), { state: "unknown", expiresAt: null });
  assert.deepEqual(credentialOf({ refreshExpiresAt: null }, NOW_MS), { state: "valid", expiresAt: null });
  assert.equal(credentialOf({ refreshExpiresAt: "garbage" }, NOW_MS).state, "valid");
  assert.equal(credentialOf({ refreshExpiresAt: 5 }, NOW_MS).expiresAt, null);
  assert.equal(credentialOf({ refreshExpiresAt: iso(NOW_MS) }, NOW_MS).state, "expired");
  assert.equal(credentialOf({ refreshExpiresAt: iso(NOW_MS + 29 * DAY) }, NOW_MS).state, "expiring");
  assert.equal(credentialOf({ refreshExpiresAt: iso(NOW_MS + 30 * DAY) }, NOW_MS).state, "valid");
  assert.deepEqual(credentialOf({ refreshExpiresAt: iso(NOW_MS + 90 * DAY), invalid: true }, NOW_MS), { state: "expired", expiresAt: iso(NOW_MS + 90 * DAY) });
  assert.equal(credentialOf({ invalid: true }, NOW_MS).expiresAt, iso(NOW_MS));
});

test("a token with more than 10 minutes left is used as is: no claim, no call", async () => {
  const ctx = makeContext(() => tokenOk());
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(session.accessToken, ACCESS);
  assert.equal(session.seq, 1);
  assert.equal(session.credential.state, "valid");
  assert.equal(ctx.calls.length, 0);
  assert.deepEqual(viewOf(ctx).refresh, []);
  assert.deepEqual(ctx.tokens.lastEvent("retro"), { refreshed: false, discarded: false, error: null });
  assert.deepEqual(ctx.tokens.lastEvent("never"), { refreshed: false, discarded: false, error: null });
});

test("inside the 10 minute margin the token is refreshed once: claim N, one call, exactly N+1 created", async () => {
  const flow = singleUse();
  const ctx = makeContext(flow.route, { files: defaultFiles(chain("retro", due())) });
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(session.accessToken, "act.fresh-1-aaaaaaaa");
  assert.equal(session.seq, 2);
  const [call] = tokenCalls(ctx);
  assert.deepEqual(call.form, { client_key: CLIENT_KEY, client_secret: CLIENT_SECRET, grant_type: "refresh_token", refresh_token: REFRESH });
  const view = viewOf(ctx);
  assert.deepEqual(view.refresh, ["1"]);
  assert.equal(view.tokens.length, 2);
  assert.deepEqual(
    { ...view.current, obtainedAt: undefined },
    {
      seq: 2,
      accessToken: "act.fresh-1-aaaaaaaa",
      accessExpiresAt: iso(NOW_MS + 86400000),
      refreshToken: "rft.rotation-1-bbbbbbbb",
      refreshExpiresAt: iso(NOW_MS + 31536000000),
      refreshHash: sha("rft.rotation-1-bbbbbbbb"),
      scope: "user.info.basic,user.info.stats,video.list",
      obtainedAt: undefined,
      source: "refresh",
      fromSeq: 1,
    }
  );
  assert.equal(view.tokens[0].refreshToken, REFRESH);
  assert.deepEqual(ctx.tokens.lastEvent("retro"), { refreshed: true, discarded: false, error: null });

  ctx.clock.ms += 24 * 3600000;
  const second = await ctx.tokens.ensureAccess(account);
  assert.equal(second.seq, 3);
  assert.equal(flow.issued[1].used, "rft.rotation-1-bbbbbbbb");
  assert.deepEqual(viewOf(ctx).refresh, ["1", "2"]);
});

test("a refresh response without a new refresh token keeps the old one in the chain", async () => {
  const ctx = makeContext(() => json200({ access_token: "act.only-access-aaaa", expires_in: 3600 }), { files: defaultFiles(chain("retro", due())) });
  await ctx.tokens.ensureAccess(account);
  const current = viewOf(ctx).current;
  assert.equal(current.refreshToken, REFRESH);
  assert.equal(current.refreshHash, sha(REFRESH));
  assert.equal(current.refreshExpiresAt, row().refreshExpiresAt);
});

function json200(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

test("the refresh call is a single attempt: a 429 is not retried and leaves a failed marker, no N+1", async () => {
  const ctx = makeContext(() => tokenFail(429, "rate_limit_exceeded", "slow down"), { files: defaultFiles(chain("retro", due())) });
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(tokenCalls(ctx).length, 1);
  assert.deepEqual(ctx.delays, []);
  assert.equal(session.accessToken, ACCESS);
  assert.equal(session.seq, 1);
  const view = viewOf(ctx);
  assert.equal(view.tokens.length, 1);
  assert.match(ctx.tokens.lastEvent("retro").error, /rate limited/);
  assert.equal(JSON.parse(ctx.fs.files.get(at("refresh", "retro", "1.failed"))).attempt, 0);
  assert.deepEqual(view.invalid, []);
});

test("after a failure the next attempt waits 5 minutes, then goes through the numbered retry claim", async () => {
  let calls = 0;
  const ctx = makeContext(() => (++calls === 1 ? tokenFail(503, "server_error", "down") : tokenOk()), { files: defaultFiles(chain("retro", due())) });
  await ctx.tokens.ensureAccess(account);
  ctx.clock.ms += BACKOFF_MS[0] - 1000;
  const early = await ctx.tokens.ensureAccess(account);
  assert.equal(calls, 1);
  assert.equal(early.seq, 1);
  assert.match(ctx.tokens.lastEvent("retro").error, /tiktok error 503/);
  ctx.clock.ms += 1000;
  ctx.fs.files.set(at("tokens", "retro", "000001.json"), JSON.stringify(expiredAccess()));
  const retried = await ctx.tokens.ensureAccess(account);
  assert.equal(calls, 2);
  assert.equal(retried.seq, 2);
  assert.deepEqual(viewOf(ctx).refresh.sort(), ["1", "1.failed", "1.retry1"]);
});

test("when the access token is already dead a failing refresh answers with a temporary problem, not a call", async () => {
  const ctx = makeContext(() => tokenFail(503, "server_error", "down"), { files: defaultFiles(chain("retro", expiredAccess())) });
  await assert.rejects(ctx.tokens.withToken(account, async () => "never"), (error) => error instanceof RefreshPendingError && error.code === "refresh_pending" && /failed \(tiktok error 503/.test(error.message) && /next attempt at/.test(error.message) && !/no TikTok call was made/.test(error.message));
  assert.equal(tokenCalls(ctx).length, 1);
  assert.equal(ctx.calls.length, 1);
});

test("retries are unbounded but backed off 5 minutes, 15 minutes, then 1 hour, and a backing-off account is unknown with the next attempt time", async () => {
  assert.deepEqual([0, 1, 2, 3, 40, "x", -1].map(backoffFor), [BACKOFF_MS[0], BACKOFF_MS[1], BACKOFF_MS[2], BACKOFF_MS[2], BACKOFF_MS[2], BACKOFF_MS[0], BACKOFF_MS[0]]);
  assert.deepEqual(BACKOFF_MS, [5 * MIN, 15 * MIN, 60 * MIN]);
  for (const [attempt, wait] of [[0, 5 * MIN], [1, 15 * MIN], [2, 60 * MIN], [7, 60 * MIN]]) {
    const ctx = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess())) });
    stamp(ctx, "refresh/retro/1", 5 * 3600000);
    for (let index = 1; index <= attempt; index++) stamp(ctx, `refresh/retro/1.retry${index}`, 5 * 3600000);
    ctx.fs.files.set(at("refresh", "retro", "1.failed"), JSON.stringify({ attempt, at: "x", error: "tiktok error 503" }));
    ctx.fs.mtimes.set(at("refresh", "retro", "1.failed"), ctx.clock.ms - (wait - 1000));
    const blocked = await ctx.tokens.ensureAccess(account);
    assert.equal(blocked.accessToken, null);
    assert.deepEqual(blocked.credential, { state: "unknown", expiresAt: row().refreshExpiresAt });
    assert.equal(blocked.pending.called, false);
    assert.match(blocked.pending.detail, new RegExp(`tiktok error 503, next attempt at ${iso(ctx.clock.ms + 1000)}`));
    assert.equal(ctx.calls.length, 0);
    const error = await ctx.tokens.withToken(account, async () => "never").catch((caught) => caught);
    assert.ok(error instanceof RefreshPendingError);
    assert.match(error.message, /no TikTok call was made/);
    assert.match(error.message, /next attempt at/);
    ctx.clock.ms += 2000;
    const retried = await ctx.tokens.ensureAccess(account);
    assert.equal(retried.seq, 2, `attempt ${attempt}`);
    assert.equal(ctx.calls.length, 1);
    assert.ok(ctx.fs.files.has(at("refresh", "retro", `1.retry${attempt + 1}`)));
  }
});

test("a claim that is silently dead for 10 minutes does not wait forever: a numbered retry takes over, with no cap on n", async () => {
  const ctx = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess())) });
  stamp(ctx, "refresh/retro/1", 30 * MIN);
  for (let index = 1; index <= 9; index++) stamp(ctx, `refresh/retro/1.retry${index}`, index === 9 ? CLAIM_DEAD_MS + 1000 : 30 * MIN);
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(session.seq, 2);
  assert.ok(ctx.fs.files.has(at("refresh", "retro", "1.retry10")));
  const young = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess())), advanceOnSleep: true });
  stamp(young, "refresh/retro/1", CLAIM_DEAD_MS - 60000);
  const pending = await young.tokens.ensureAccess(account);
  assert.equal(pending.accessToken, null);
  assert.equal(young.calls.length, 0);
});

test("a winner that was suspended after taking the claim abandons before sending, by its own clock or by the file time", async () => {
  const byClock = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess())) });
  const open = byClock.fs.open.bind(byClock.fs);
  byClock.fs.open = async (target, flags) => {
    const handle = await open(target, flags);
    if (target === at("refresh", "retro", "1")) byClock.clock.ms += CLAIM_OWN_MS + 1000;
    return handle;
  };
  const first = await byClock.tokens.ensureAccess(account);
  assert.equal(byClock.calls.length, 0);
  assert.equal(first.accessToken, null);
  assert.match(first.pending.detail, /went stale before the request was sent, next attempt at/);
  assert.equal(first.pending.called, false);
  assert.ok(!byClock.fs.files.has(at("refresh", "retro", "1.failed")));
  assert.equal(viewOf(byClock).tokens.length, 1);

  byClock.clock.ms += CLAIM_DEAD_MS;
  const retried = await byClock.tokens.ensureAccess(account);
  assert.equal(retried.seq, 2);
  assert.equal(byClock.calls.length, 1);
  assert.deepEqual(viewOf(byClock).refresh, ["1", "1.retry1"]);

  const byFile = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess())) });
  const openFile = byFile.fs.open.bind(byFile.fs);
  byFile.fs.open = async (target, flags) => {
    const handle = await openFile(target, flags);
    if (target === at("refresh", "retro", "1")) byFile.fs.mtimes.set(target, byFile.clock.ms - CLAIM_OWN_MS - 1000);
    return handle;
  };
  await byFile.tokens.ensureAccess(account);
  assert.equal(byFile.calls.length, 0);

  const young = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess())) });
  await young.tokens.ensureAccess(account);
  assert.equal(young.calls.length, 1);
});

test("a winner abandons when a later numbered retry exists, but earlier attempts do not block a retry winner", async () => {
  const later = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess())) });
  const open = later.fs.open.bind(later.fs);
  later.fs.open = async (target, flags) => {
    const handle = await open(target, flags);
    if (target === at("refresh", "retro", "1")) later.fs.files.set(at("refresh", "retro", "1.retry1"), "{}");
    return handle;
  };
  await later.tokens.ensureAccess(account);
  assert.equal(later.calls.length, 0);

  const retry = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess())) });
  stamp(retry, "refresh/retro/1", CLAIM_DEAD_MS + 1000);
  await retry.tokens.ensureAccess(account);
  assert.equal(retry.calls.length, 1);
});

test("a losing process keeps using the old token while it is still valid, without waiting or calling", async () => {
  const ctx = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", due())) });
  stamp(ctx, "refresh/retro/1", 10000);
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(session.accessToken, ACCESS);
  assert.equal(session.seq, 1);
  assert.equal(ctx.calls.length, 0);
  assert.deepEqual(viewOf(ctx).refresh, ["1"]);
});

test("a losing process with a dead access token polls for N+1 and picks it up without calling", async () => {
  const ctx = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess())) });
  stamp(ctx, "refresh/retro/1", 10000);
  setTimeout(() => {
    ctx.fs.files.set(at("tokens", "retro", "000002.json"), JSON.stringify(row({ accessToken: "act.from-winner-aaaa", fromSeq: 1, source: "refresh" })));
  }, 20);
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(session.accessToken, "act.from-winner-aaaa");
  assert.equal(session.seq, 2);
  assert.equal(ctx.calls.length, 0);
});

test("a loser that never sees N+1 gives up after 10 seconds with a temporary problem and makes no call", async () => {
  const ctx = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess())), advanceOnSleep: true });
  stamp(ctx, "refresh/retro/1", 10000);
  const before = ctx.clock.ms;
  const error = await ctx.tokens.withToken(account, async () => "never").catch((caught) => caught);
  assert.ok(error instanceof RefreshPendingError);
  assert.match(error.message, /another process is refreshing/);
  assert.ok(ctx.clock.ms - before >= REFRESH_WAIT_MS);
  assert.ok(ctx.clock.ms - before < REFRESH_WAIT_MS + 1000, "a loser waits at most about 10 seconds");
  assert.equal(ctx.calls.length, 0);
});

test("after winning the claim the refresher re-checks N is still the highest and abandons without calling", async () => {
  const ctx = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", due())) });
  const original = ctx.fs.open.bind(ctx.fs);
  ctx.fs.open = async (target, flags) => {
    const handle = await original(target, flags);
    if (target === at("refresh", "retro", "1")) {
      ctx.fs.files.set(at("tokens", "retro", "000002.json"), JSON.stringify(row({ accessToken: "act.newer-chain-aaaa", source: "auth" })));
    }
    return handle;
  };
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(session.accessToken, "act.newer-chain-aaaa");
  assert.equal(ctx.calls.length, 0);
});

test("a refreshed token is discarded when a newer chain entry took N+1 meanwhile, and health can see it", async () => {
  const ctx = makeContext(
    (call) => {
      ctx.fs.files.set(at("tokens", "retro", "000002.json"), JSON.stringify(row({ accessToken: "act.helper-wrote-aaaa", source: "auth", refreshToken: "rft.helper-helper-helper" })));
      return tokenOk();
    },
    { files: defaultFiles(chain("retro", due())) }
  );
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(session.accessToken, "act.helper-wrote-aaaa");
  assert.equal(session.seq, 2);
  assert.equal(viewOf(ctx).tokens.length, 2);
  assert.deepEqual(ctx.tokens.lastEvent("retro"), { refreshed: false, discarded: true, error: null });
});

test("an invalid_grant from the refresh invalidates only that seq and reports the credential as expired", async () => {
  const ctx = makeContext(() => tokenFail(400, "invalid_grant", `Refresh token ${REFRESH} is invalid`), { files: defaultFiles(chain("retro", expiredAccess())) });
  const error = await ctx.tokens.withToken(account, async () => "never").catch((caught) => caught);
  assert.ok(error instanceof CredentialError);
  assert.equal(error.code, "credential_expired");
  assert.match(error.message, /run the auth helper \(node src\/auth\.js retro\)/);
  assert.ok(!error.message.includes(REFRESH));
  assert.deepEqual(viewOf(ctx).invalid, [1]);
  assert.equal((await ctx.tokens.inspect(account)).state, "expired");
  ctx.fs.files.set(at("tokens", "retro", "000002.json"), JSON.stringify(row({ accessToken: "act.newer-aaaaaaaa", source: "auth" })));
  assert.equal((await ctx.tokens.inspect(account)).state, "valid");
  assert.equal((await ctx.tokens.withToken(account, async (token) => token)), "act.newer-aaaaaaaa");
});

test("an expired refresh token date answers expired without any call", async () => {
  const ctx = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess({ refreshExpiresAt: iso(NOW_MS - 1000) }))) });
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(session.credential.state, "expired");
  assert.equal(session.accessToken, null);
  await assert.rejects(ctx.tokens.withToken(account, async () => "never"), CredentialError);
  assert.equal(ctx.calls.length, 0);
});

test("no chain and no seed is a missing credential (unknown) without waiting or calling", async () => {
  const ctx = makeContext(() => tokenOk(), { files: {} });
  assert.deepEqual(await ctx.tokens.inspect(account), { state: "unknown", expiresAt: null });
  const error = await ctx.tokens.withToken(account, async () => "never").catch((caught) => caught);
  assert.equal(error.code, "credential_missing");
  assert.match(error.message, /missing: run the auth helper/);
  assert.equal(ctx.calls.length, 0);
});

test("an access token the API rejects is marked, refreshed once and the call retried once", async () => {
  const flow = singleUse();
  const ctx = makeContext(flow.route);
  let tries = 0;
  const result = await ctx.tokens.withToken(account, async (token) => {
    tries += 1;
    if (tries === 1) throw Object.assign(new Error("expired"), { code: "access_token_invalid", status: 401 });
    return token;
  });
  assert.equal(result, "act.fresh-1-aaaaaaaa");
  assert.deepEqual(viewOf(ctx).rejected, [1]);
  assert.equal(flow.issued[0].used, REFRESH);

  const stubborn = makeContext(singleUse().route);
  let attempts = 0;
  await assert.rejects(
    stubborn.tokens.withToken(account, async () => {
      attempts += 1;
      throw Object.assign(new Error("still"), { status: 401 });
    }),
    /still/
  );
  assert.equal(attempts, 2);
  await assert.rejects(stubborn.tokens.withToken(account, async () => {
    throw new Error("other failure");
  }), /other failure/);
});

test("a rejected token already replaced by another process is not refreshed again", async () => {
  const flow = singleUse();
  const ctx = makeContext(flow.route);
  let tries = 0;
  const result = await ctx.tokens.withToken(account, async (token) => {
    tries += 1;
    if (tries === 1) {
      ctx.fs.files.set(at("tokens", "retro", "000002.json"), JSON.stringify(row({ accessToken: "act.someone-else-aaaa", source: "refresh", fromSeq: 1 })));
      throw Object.assign(new Error("expired"), { code: "access_token_invalid" });
    }
    return token;
  });
  assert.equal(result, "act.someone-else-aaaa");
  assert.equal(flow.issued.length, 0);
});

test("a seed refresh token is adopted once as an access-less chain entry and used for the first refresh", async () => {
  const flow = singleUse();
  const seeded = [{ ...ACCOUNTS[0], seedRefreshToken: "rft.seed-seed-seed-seed" }];
  const ctx = makeContext(flow.route, { files: {}, accounts: seeded });
  const session = await ctx.tokens.ensureAccess(seeded[0]);
  assert.equal(flow.issued[0].used, "rft.seed-seed-seed-seed");
  assert.equal(session.seq, 2);
  const view = viewOf(ctx);
  assert.equal(view.tokens[0].source, "seed");
  assert.equal(view.tokens[0].accessToken, null);
  assert.equal(view.tokens[0].refreshHash, sha("rft.seed-seed-seed-seed"));
  assert.deepEqual(view.seeds, [sha("rft.seed-seed-seed-seed")]);
  assert.equal(JSON.parse(ctx.fs.files.get(at("seeds", "retro", sha("rft.seed-seed-seed-seed")))).seq, 1);
  const again = makeContext(flow.route, { files: {}, accounts: seeded, sharedFiles: ctx.fs.files, sharedDirs: ctx.fs.dirs });
  await again.tokens.ensureAccess(seeded[0]);
  assert.equal(viewOf(again).tokens.length, 2);
  assert.equal(flow.issued.length, 1);
});

test("a seed already in the chain is marked as seen without a new seq, a different seed goes on top", async () => {
  const existing = [{ ...ACCOUNTS[0], seedRefreshToken: REFRESH }];
  const ctx = makeContext(() => tokenOk(), { accounts: existing });
  await ctx.tokens.ensureAccess(existing[0]);
  assert.equal(viewOf(ctx).tokens.length, 1);
  assert.deepEqual(viewOf(ctx).seeds, [sha(REFRESH)]);
  assert.equal(JSON.parse(ctx.fs.files.get(at("seeds", "retro", sha(REFRESH)))).seq, 1);

  const fresh = [{ ...ACCOUNTS[0], seedRefreshToken: "rft.brand-new-seed-seed" }];
  const next = makeContext(() => tokenOk(), { accounts: fresh, sharedFiles: ctx.fs.files, sharedDirs: ctx.fs.dirs });
  const session = await next.tokens.ensureAccess(fresh[0]);
  assert.equal(viewOf(next).tokens.length, 1, "a valid chain beats a seed it has not seen");
  assert.equal(session.credential.state, "valid");
  assert.equal(JSON.parse(next.fs.files.get(at("seeds", "retro", sha("rft.brand-new-seed-seed")))).seq, null);
});

test("seedAfterAuth: seeds only get adopted when the chain is empty or its current seq is expired or invalid, never over an auth or refreshed token", async () => {
  const seed = "rft.env-seed-env-seed-0001";
  const accounts = [{ ...ACCOUNTS[0], seedRefreshToken: seed }];
  for (const files of [defaultFiles(chain("retro", row({ source: "auth" }))), defaultFiles(chain("retro", row({ source: "auth" }), row({ source: "refresh", fromSeq: 1 })))]) {
    const ctx = makeContext(() => tokenOk(), { files, accounts });
    await ctx.tokens.ensureAccess(accounts[0]);
    const view = viewOf(ctx);
    assert.ok(view.tokens.every((token) => token.source !== "seed"));
    assert.equal(JSON.parse(ctx.fs.files.get(at("seeds", "retro", sha(seed)))).seq, null);
    assert.equal(ctx.calls.length, 0);
  }
  const expired = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", row({ refreshExpiresAt: iso(NOW_MS - 1000) }))), accounts });
  await expired.tokens.ensureAccess(accounts[0]);
  assert.equal(viewOf(expired).tokens[1].source, "seed");
  const invalid = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", row()), { [at("invalid", "retro", "1")]: "{}" }), accounts });
  await invalid.tokens.ensureAccess(accounts[0]);
  assert.equal(viewOf(invalid).tokens[1].source, "seed");
  const seen = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", row())), accounts });
  await seen.tokens.ensureAccess(accounts[0]);
  seen.fs.files.set(at("invalid", "retro", "1"), "{}");
  const again = makeContext(() => tokenOk(), { accounts, sharedFiles: seen.fs.files, sharedDirs: seen.fs.dirs });
  await again.tokens.ensureAccess(accounts[0]);
  assert.equal(viewOf(again).tokens.length, 1, "a seed already seen is never adopted later");
});

test("an empty seed marker is an orphan: young ones are left alone, old ones are rescued once per numbered retry", async () => {
  const seed = "rft.orphan-orphan-orphan";
  const accounts = [{ ...ACCOUNTS[0], seedRefreshToken: seed }];
  const marker = `seeds/retro/${sha(seed)}`;
  const young = makeContext(() => tokenOk(), { files: defaultFiles(), accounts });
  stamp(young, marker, 1000);
  await young.tokens.ensureAccess(accounts[0]);
  assert.equal(viewOf(young).tokens.length, 1);

  const old = makeContext(() => tokenOk(), { files: defaultFiles(chain("retro", expiredAccess({ refreshExpiresAt: iso(NOW_MS - 1000) }))), accounts });
  stamp(old, marker, ORPHAN_MS + 1000);
  await old.tokens.ensureAccess(accounts[0]);
  assert.equal(viewOf(old).tokens.length, 3);
  assert.equal(viewOf(old).tokens[1].source, "seed");
  assert.ok(old.fs.files.has(at(...`${marker}.retry1`.split("/"))));
  assert.equal(JSON.parse(old.fs.files.get(at(...marker.split("/")))).seq, 2);

  const finished = makeContext(() => tokenOk(), { files: defaultFiles(), accounts });
  finished.fs.files.set(at(...marker.split("/")), JSON.stringify({ at: "x", seq: 1 }));
  await finished.tokens.ensureAccess(accounts[0]);
  assert.equal(viewOf(finished).tokens.length, 1);

  const exhausted = makeContext(() => tokenOk(), { files: defaultFiles(), accounts });
  stamp(exhausted, marker, 10 * MIN);
  for (let index = 1; index <= 5; index++) stamp(exhausted, `${marker}.retry${index}`, 10 * MIN);
  await exhausted.tokens.ensureAccess(accounts[0]);
  assert.equal(viewOf(exhausted).tokens.length, 1);
});

test("a seed with an empty state directory waits for the adopter, and gives up as missing", async () => {
  const seed = "rft.waiting-waiting-wait";
  const accounts = [{ ...ACCOUNTS[0], seedRefreshToken: seed }];
  const ctx = makeContext(() => tokenOk(), { files: {}, accounts, advanceOnSleep: true });
  stamp(ctx, `seeds/retro/${sha(seed)}`, 1000);
  assert.deepEqual(await ctx.tokens.inspect(accounts[0]), { state: "unknown", expiresAt: null });
});

test("saveAuthorization creates the next free seq and beats an in-flight refresh through the exact N+1 rule", async () => {
  const helperResponse = { access_token: "act.helper-access-aaaa", expires_in: 7200, refresh_token: "rft.helper-refresh-aaaa", refresh_expires_in: 1000000, scope: "video.list" };
  const ctx = makeContext(
    async () => {
      await ctx.tokens.saveAuthorization(account, helperResponse);
      return tokenOk();
    },
    { files: defaultFiles(chain("retro", due())) }
  );
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(session.accessToken, "act.helper-access-aaaa");
  const view = viewOf(ctx);
  assert.equal(view.tokens.length, 2);
  assert.equal(view.current.source, "auth");
  assert.equal(view.current.refreshHash, sha("rft.helper-refresh-aaaa"));
  assert.equal(await ctx.tokens.saveAuthorization(account, helperResponse), 3);
  await assert.rejects(ctx.tokens.saveAuthorization(account, { access_token: "act.no-refresh-aaaa", expires_in: 3600 }), (error) => error.message === "unrecognized response shape (oauth token)");
});

test("a dead claim is rescued through a numbered retry; if the winner had consumed the token the retry gets invalid_grant and marks the seq", async () => {
  const flow = singleUse();
  const ctx = makeContext(flow.route, { files: defaultFiles(chain("retro", expiredAccess())) });
  stamp(ctx, "refresh/retro/1", CLAIM_DEAD_MS + 1000);
  const rescued = await ctx.tokens.ensureAccess(account);
  assert.equal(rescued.seq, 2);
  assert.deepEqual(viewOf(ctx).refresh, ["1", "1.retry1"]);
  assert.equal(flow.issued.length, 1);

  const consumed = singleUse();
  const second = makeContext(consumed.route, { files: defaultFiles(chain("retro", expiredAccess())) });
  stamp(second, "refresh/retro/1", CLAIM_DEAD_MS + 1000);
  consumed.route({ path: "/v2/oauth/token/", form: { refresh_token: REFRESH } });
  await assert.rejects(second.tokens.withToken(account, async () => "never"), CredentialError);
  assert.deepEqual(viewOf(second).invalid, [1]);
  assert.deepEqual(viewOf(second).refresh, ["1", "1.retry1"]);
  await assert.rejects(second.tokens.withToken(account, async () => "never"), CredentialError);
  assert.equal(second.calls.length, 1);
});

test("a refresh slower than 60 seconds on the clock is never used twice: the claim is only dead after 10 minutes", async () => {
  const flow = singleUse();
  const shared = { files: new Map(), dirs: new Set() };
  const clock = { ms: NOW_MS };
  const loserResults = [];
  const winnerRoute = async (call) => {
    clock.ms += 90000;
    loserResults.push(await loser.tokens.ensureAccess(account).catch((error) => error));
    return flow.route(call);
  };
  const files = defaultFiles(chain("retro", expiredAccess()));
  const winner = makeContext(winnerRoute, { files, sharedFiles: shared.files, sharedDirs: shared.dirs, clock, advanceOnSleep: true });
  const loser = makeContext(flow.route, { files: {}, sharedFiles: shared.files, sharedDirs: shared.dirs, clock, advanceOnSleep: true });
  const session = await winner.tokens.ensureAccess(account);
  assert.equal(session.accessToken, "act.fresh-1-aaaaaaaa");
  assert.equal(flow.issued.length, 1);
  assert.equal(loser.calls.length, 0);
  assert.ok(loserResults[0] instanceof Error || loserResults[0].accessToken === null);
  assert.equal(loserResults[0].accessToken ?? null, null);
  assert.deepEqual(viewOf(winner).refresh, ["1"]);
  assert.equal(viewOf(winner).tokens.length, 2);
});

test("a 429 after a 70 second wait leaves a failed marker that blocks every other process for 5 minutes", async () => {
  const clock = { ms: NOW_MS };
  const shared = { files: new Map(), dirs: new Set() };
  const files = defaultFiles(chain("retro", due()));
  const slow = makeContext(
    async () => {
      clock.ms += 70000;
      return tokenFail(429, "rate_limit_exceeded", "slow");
    },
    { files, sharedFiles: shared.files, sharedDirs: shared.dirs, clock }
  );
  const other = makeContext(() => tokenOk(), { files: {}, sharedFiles: shared.files, sharedDirs: shared.dirs, clock });
  await slow.tokens.ensureAccess(account);
  const blocked = await other.tokens.ensureAccess(account);
  assert.equal(other.calls.length, 0);
  assert.equal(blocked.seq, 1);
  assert.match(other.tokens.lastEvent("retro").error, /rate limited/);
  clock.ms += BACKOFF_MS[0];
  await other.tokens.ensureAccess(account);
  assert.equal(other.calls.length, 1);
});

test("the CredentialError and RefreshPendingError messages never expose tokens", () => {
  const missing = new CredentialError(account, "unknown");
  assert.equal(missing.code, "credential_missing");
  assert.ok(missing instanceof Error);
  const pending = new RefreshPendingError(account, "detail");
  assert.match(pending.message, /account "retro" is pending \(detail\): no TikTok call was made/);
  const called = new RefreshPendingError(account, "HTTP 500", { called: true });
  assert.match(called.message, /failed \(HTTP 500\): try again later/);
  assert.ok(!/no TikTok call/.test(called.message));
  void apiFail;
  void ROTATED;
});

test("a chain whose top file is unparseable is pending for 30 seconds, then damaged and terminal, never missing", async () => {
  const top = at("tokens", "retro", "000001.json");
  const ctx = makeContext(() => tokenOk(), { files: { [top]: '{"refreshToken":' } });
  const pending = await ctx.tokens.readCurrent("retro");
  assert.equal(pending.pending, true);
  assert.equal(pending.seq, 1);
  assert.deepEqual(await ctx.tokens.inspect(account), { state: "unknown", expiresAt: null, pendingSeq: 1 });
  await assert.rejects(
    ctx.tokens.withToken(account, async () => "never"),
    (error) => error instanceof RefreshPendingError && /not readable yet/.test(error.message) && !/auth helper/.test(error.message)
  );
  assert.equal(ctx.calls.length, 0);
  assert.deepEqual(viewOf(ctx).refresh, []);
  ctx.fs.mtimes.set(top, ctx.clock.ms - 30001);
  const current = await ctx.tokens.readCurrent("retro");
  assert.equal(current.damaged, true);
  assert.equal(current.seq, 1);
  assert.deepEqual(await ctx.tokens.inspect(account), { state: "expired", expiresAt: NOW.toISOString(), damagedSeq: 1 });
  await assert.rejects(ctx.tokens.withToken(account, async () => "never"), (error) => error instanceof CredentialError && /token chain damaged at seq 1: run the auth helper/.test(error.message));
  assert.equal(ctx.calls.length, 0);
  const complete = makeContext(() => tokenOk(), { files: { [top]: "[]" } });
  assert.equal((await complete.tokens.readCurrent("retro")).damaged, true);
});

test("a seed is never adopted above a pending or damaged top file, and the marker is not consumed", async () => {
  const seed = "rft.above-above-above-0001";
  const accounts = [{ ...ACCOUNTS[0], seedRefreshToken: seed }];
  for (const [content, ageMs, expectedState] of [['{"refreshToken":', 0, "unknown"], ["", 29000, "unknown"], ['{"refreshToken":', 31000, "expired"], ["[]", 0, "expired"]]) {
    const files = defaultFiles(chain("retro", row({ refreshExpiresAt: iso(NOW_MS - 1000) })));
    files[at("tokens", "retro", "000002.json")] = content;
    const ctx = makeContext(() => tokenOk(), { files, accounts });
    ctx.fs.mtimes.set(at("tokens", "retro", "000002.json"), ctx.clock.ms - ageMs);
    const credential = await ctx.tokens.inspect(accounts[0]);
    assert.equal(credential.state, expectedState);
    await ctx.tokens.inspect(accounts[0]);
    assert.ok(!ctx.fs.files.has(at("tokens", "retro", "000003.json")), content);
    assert.deepEqual(viewOf(ctx).seeds, []);
    assert.equal(ctx.calls.length, 0);
  }
});

test("a slow auth helper write of 1.6 seconds never lets a seed or a refresh overwrite it, and its row ends up current", async () => {
  const seed = "rft.slow-slow-slow-0001";
  const accounts = [{ ...ACCOUNTS[0], seedRefreshToken: seed }];
  const helperRow = row({ refreshToken: "rft.helper-helper-0001", refreshHash: sha("rft.helper-helper-0001"), accessExpiresAt: iso(NOW_MS + DAY) });
  const top = at("tokens", "retro", "000001.json");
  const ctx = makeContext(() => tokenOk(), { files: { [top]: "" }, accounts, advanceOnSleep: true });
  ctx.fs.mtimes.set(top, ctx.clock.ms);
  for (let elapsed = 0; elapsed <= 1600; elapsed += 200) {
    const state = await ctx.tokens.inspect(accounts[0]);
    assert.equal(state.state, "unknown", `at ${elapsed} ms`);
    assert.equal(state.pendingSeq, 1);
    ctx.clock.ms += 200;
    assert.ok(!ctx.fs.files.has(at("tokens", "retro", "000002.json")));
  }
  ctx.fs.files.set(top, JSON.stringify(helperRow));
  const done = await ctx.tokens.inspect(accounts[0]);
  assert.equal(done.state, "valid");
  const current = await ctx.tokens.readCurrent("retro");
  assert.equal(current.seq, 1);
  assert.equal(current.refreshToken, "rft.helper-helper-0001");
  assert.equal(viewOf(ctx).tokens.length, 1);
  assert.equal(ctx.calls.length, 0);
  assert.deepEqual(viewOf(ctx).refresh, []);
  await ctx.tokens.inspect(accounts[0]);
  assert.equal(viewOf(ctx).tokens.length, 1);
});

test("seed adoption creates exactly the observed highest seq plus one with wx: on EEXIST it abandons, frees its marker and re-evaluates on the next call", async () => {
  const seed = "rft.abandon-abandon-0001";
  const accounts = [{ ...ACCOUNTS[0], seedRefreshToken: seed }];
  const ctx = makeContext(() => tokenOk(), { files: {}, accounts });
  const readdir = ctx.fs.readdir.bind(ctx.fs);
  let stale = true;
  let listings = 0;
  ctx.fs.readdir = async (target) => {
    if (target === at("tokens", "retro")) listings += 1;
    if (stale && listings === 2 && target === at("tokens", "retro")) {
      stale = false;
      ctx.fs.files.set(at("tokens", "retro", "000001.json"), JSON.stringify(row({ source: "auth" })));
      return [];
    }
    return readdir(target);
  };
  const first = await ctx.tokens.inspect(accounts[0]);
  assert.equal(first.state, "valid");
  const view = viewOf(ctx);
  assert.equal(view.tokens.length, 1);
  assert.equal(view.tokens[0].source, "auth");
  assert.deepEqual(view.seeds, []);
  await ctx.tokens.inspect(accounts[0]);
  assert.deepEqual(viewOf(ctx).seeds, [sha(seed)]);
  assert.equal(JSON.parse(ctx.fs.files.get(at("seeds", "retro", sha(seed)))).seq, null);
  assert.equal(viewOf(ctx).tokens.length, 1);
});

test("a delayed winner whose answer arrives when N+1 already exists discards it without marking anything", async () => {
  for (const failure of [() => tokenFail(400, "invalid_grant", "already used"), () => tokenFail(503, "server_error", "down")]) {
    const ctx = makeContext(
      () => {
        ctx.fs.files.set(at("tokens", "retro", "000002.json"), JSON.stringify(row({ accessToken: "act.rescuer-aaaaaaaa", source: "refresh", fromSeq: 1 })));
        return failure();
      },
      { files: defaultFiles(chain("retro", expiredAccess())) }
    );
    const session = await ctx.tokens.ensureAccess(account);
    assert.equal(session.accessToken, "act.rescuer-aaaaaaaa");
    assert.equal(session.seq, 2);
    assert.deepEqual(ctx.tokens.lastEvent("retro"), { refreshed: false, discarded: true, error: null });
    const view = viewOf(ctx);
    assert.deepEqual(view.invalid, []);
    assert.ok(!ctx.fs.files.has(at("refresh", "retro", "1.failed")));
  }
});

test("waiting for an orphan seed marker is capped at about 10 seconds", async () => {
  const seed = "rft.orphan-cap-orphan-cap";
  const accounts = [{ ...ACCOUNTS[0], seedRefreshToken: seed }];
  const ctx = makeContext(() => tokenOk(), { files: {}, accounts, advanceOnSleep: true });
  stamp(ctx, `seeds/retro/${sha(seed)}`, 1000);
  const before = ctx.clock.ms;
  assert.deepEqual(await ctx.tokens.inspect(accounts[0]), { state: "unknown", expiresAt: null });
  const waited = ctx.clock.ms - before;
  assert.ok(waited >= WAIT_MS && waited < WAIT_MS + 1000, `waited ${waited} ms`);
  assert.equal(WAIT_MS, 10000);
});

test("retry claims of older seqs never inflate the attempt index or the backoff of the current seq", async () => {
  const files = defaultFiles(chain("retro", expiredAccess({ refreshToken: "rft.first-first-first-1", refreshHash: sha("rft.first-first-first-1") }), expiredAccess()));
  for (const name of ["1", "1.retry1", "1.retry2", "1.failed"]) files[at("refresh", "retro", name)] = name === "1.failed" ? JSON.stringify({ attempt: 2, at: "x", error: "rate limited" }) : "{}";
  const ctx = makeContext(() => tokenOk(), { files });
  for (const name of ["1", "1.retry1", "1.retry2", "1.failed"]) ctx.fs.mtimes.set(at("refresh", "retro", name), ctx.clock.ms - 1000);
  const session = await ctx.tokens.ensureAccess(account);
  assert.equal(session.accessToken, ACCESS);
  const view = viewOf(ctx);
  assert.ok(view.refresh.includes("2"));
  assert.ok(!view.refresh.some((name) => name.startsWith("2.retry")));
  assert.equal(ctx.calls.filter((call) => call.path === "/v2/oauth/token/")[0].form.refresh_token, REFRESH);
  assert.equal(view.tokens.length, 3);
});
