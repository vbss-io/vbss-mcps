import { test } from "node:test";
import assert from "node:assert/strict";
import { runAuth } from "../src/auth.js";
import {
  ACCESS,
  apiFail,
  apiOk,
  CLIENT_KEY,
  CLIENT_SECRET,
  makeContext,
  makeFs,
  REDIRECT_URI,
  ROTATED,
  STATE_PATH,
  stateOf,
  tokenOk,
  validState,
} from "./helpers.js";

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 3)));
const NEAR_EXPIRY = {
  accessToken: "act.old",
  accessExpiresAt: "2026-11-18T12:05:00.000Z",
  refreshToken: "rft.sharedsharedshared",
  refreshExpiresAt: "2027-05-01T00:00:00.000Z",
  history: {},
};

function twoProcesses(route, state = validState({ retro: NEAR_EXPIRY })) {
  const fs = makeFs({ [STATE_PATH]: JSON.stringify(state) });
  const a = makeContext(route, { fsOverride: fs, storeSleep: realSleep });
  const b = makeContext(route, { fsOverride: fs, storeSleep: realSleep });
  const tokenCalls = () => [...a.calls, ...b.calls].filter((call) => call.path === "/v2/oauth/token/");
  return { fs, a, b, tokenCalls };
}

function slowRefresh(used) {
  return async (call) => {
    if (call.path !== "/v2/oauth/token/") {
      return apiOk({ user: { follower_count: 1, following_count: 1, likes_count: 1, video_count: 1 } });
    }
    used.push(call.form.refresh_token);
    await new Promise((resolve) => setTimeout(resolve, 15));
    return tokenOk();
  };
}

test("two independent processes near expiry at once cause exactly one refresh and both get the new token", async () => {
  const used = [];
  const { fs, a, b, tokenCalls } = twoProcesses(slowRefresh(used));
  const tokens = await Promise.all([a.api.ensureAccessToken("retro"), b.api.ensureAccessToken("retro")]);
  assert.deepEqual(tokens, [ACCESS, ACCESS]);
  assert.equal(tokenCalls().length, 1);
  assert.deepEqual(used, ["rft.sharedsharedshared"]);
  assert.equal(stateOf(fs).accounts.retro.refreshToken, ROTATED);
  assert.ok(!fs.files.has(`${STATE_PATH}.lock`));
});

test("many callers across processes still refresh once and never reuse a burned refresh token", async () => {
  const used = [];
  const { a, b, tokenCalls } = twoProcesses(slowRefresh(used));
  await Promise.all([1, 2, 3].flatMap(() => [a.api.ensureAccessToken("retro"), b.api.ensureAccessToken("retro")]));
  assert.equal(tokenCalls().length, 1);
  assert.equal(new Set(used).size, used.length);
});

test("a process whose token was rejected reuses a token another process already renewed", async () => {
  const used = [];
  const rejectedState = validState({ retro: { ...NEAR_EXPIRY, accessToken: "act.rejected-token", accessExpiresAt: "2026-11-19T12:00:00.000Z" } });
  const { a, b, tokenCalls } = twoProcesses(slowRefresh(used), rejectedState);
  assert.equal(await a.api.ensureAccessToken("retro", { rejected: "act.rejected-token" }), ACCESS);
  assert.equal(await b.api.ensureAccessToken("retro", { rejected: "act.rejected-token" }), ACCESS);
  assert.equal(tokenCalls().length, 1);
});

test("history written by two processes at the same time is preserved, per day and per account", async () => {
  const { fs, a, b } = twoProcesses(() => tokenOk());
  const days = Array.from({ length: 8 }, (_, index) => `2026-11-${String(10 + index).padStart(2, "0")}`);
  await Promise.all(
    days.map((day, index) =>
      (index % 2 === 0 ? a : b).store.recordTotals(index % 4 < 2 ? "retro" : "imag", day, { followers: index, likes: index, videos: index })
    )
  );
  const state = stateOf(fs).accounts;
  const stored = [...Object.keys(state.retro.history), ...Object.keys(state.imag.history)].sort();
  assert.deepEqual(stored, days);
});

test("a process holding stale memory cannot overwrite tokens or history written by another", async () => {
  const { fs, a, b } = twoProcesses(() => tokenOk());
  const staleView = await a.store.getAccount("retro");
  assert.equal(staleView.refreshToken, "rft.sharedsharedshared");
  await b.store.saveTokens("retro", { refreshToken: "rft.newfromotherproc", accessToken: "act.other-process-token" });
  await b.store.recordTotals("retro", "2026-11-17", { followers: 5, likes: 5, videos: 5 });
  await a.store.recordTotals("retro", "2026-11-18", { followers: 6, likes: 6, videos: 6 });
  const account = stateOf(fs).accounts.retro;
  assert.equal(account.refreshToken, "rft.newfromotherproc");
  assert.equal(account.accessToken, "act.other-process-token");
  assert.deepEqual(Object.keys(account.history), ["2026-11-17", "2026-11-18"]);
});

test("a failing refresh in one process releases the lock so the other one can proceed", async () => {
  let attempt = 0;
  const { fs, a, b } = twoProcesses(async () => {
    attempt += 1;
    return attempt === 1 ? apiFail(503, "temporarily_unavailable", "later") : tokenOk();
  });
  await assert.rejects(a.api.ensureAccessToken("retro"), /HTTP 503/);
  assert.ok(!fs.files.has(`${STATE_PATH}.lock`));
  assert.equal(await b.api.ensureAccessToken("retro"), ACCESS);
});

test("the auth helper and a running server share the lock: tokens and history both survive", async () => {
  const fs = makeFs({ [STATE_PATH]: JSON.stringify(validState({ retro: { history: {} } })) });
  const server = makeContext(() => tokenOk(), { fsOverride: fs, storeSleep: realSleep });
  const lines = [];
  const env = {
    TIKTOK_CLIENT_KEY: CLIENT_KEY,
    TIKTOK_CLIENT_SECRET: CLIENT_SECRET,
    TIKTOK_REDIRECT_URI: REDIRECT_URI,
    TIKTOK_ACCOUNTS: "retro:proj-retro,imag:proj-imag",
    TIKTOK_STATE_FILE: STATE_PATH,
  };
  const auth = runAuth({
    argv: ["retro"],
    env,
    fetchImpl: async () => tokenOk(),
    fs,
    now: () => new Date("2026-11-18T12:00:00Z"),
    prompt: async () => "justthecode",
    print: (line) => lines.push(line),
    sleep: realSleep,
  });
  const writes = Array.from({ length: 5 }, (_, index) =>
    server.store.recordTotals("imag", `2026-11-0${index + 1}`, { followers: index, likes: index, videos: index })
  );
  const [code] = await Promise.all([auth, ...writes]);
  assert.equal(code, 0);
  const state = stateOf(fs).accounts;
  assert.equal(state.retro.refreshToken, ROTATED);
  assert.equal(Object.keys(state.imag.history).length, 5);
  assert.ok(!fs.files.has(`${STATE_PATH}.lock`));
});
