import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/server.js";
import { ACCESS, apiOk, chain, CLIENT_KEY, CLIENT_SECRET, makeFetch, makeFs, NOW, REDIRECT_URI, row, STATE_DIR, viewOf } from "./helpers.js";

const ENV = {
  TIKTOK_CLIENT_KEY: CLIENT_KEY,
  TIKTOK_CLIENT_SECRET: CLIENT_SECRET,
  TIKTOK_REDIRECT_URI: REDIRECT_URI,
  TIKTOK_ACCOUNTS: "retro:proj-retro",
  TIKTOK_STATE_DIR: STATE_DIR,
};

test("createServer wires config, state, client and tools", async () => {
  const fs = makeFs(chain("retro", row()));
  const { fetchImpl, calls } = makeFetch(() => apiOk({ user: { follower_count: 1, following_count: 2, likes_count: 3, video_count: 4 } }));
  const server = createServer({ env: ENV, fetchImpl, fs, now: () => NOW, sleep: async () => {} });
  assert.equal(typeof server.connect, "function");
  const tool = server._registeredTools.list_accounts;
  const result = await tool.handler({}, {});
  assert.equal(JSON.parse(result.content[0].text).accounts[0].follower_count, 1);
  assert.equal(calls[0].headers.Authorization, `Bearer ${ACCESS}`);
  assert.equal(viewOf({ fs }).tokens.length, 1);
});

test("createServer works with the defaults and fails fast naming the missing variable", () => {
  const server = createServer({ env: ENV });
  assert.equal(typeof server.connect, "function");
  assert.throws(() => createServer({ env: {} }), /TIKTOK_CLIENT_KEY/);
});

test("createServer uses the real clock and file system defaults for tool calls", async () => {
  const fs = makeFs(chain("retro", row({ accessExpiresAt: new Date(Date.now() + 86400000).toISOString() })));
  const { fetchImpl } = makeFetch(() => apiOk({ user: { follower_count: 9, following_count: 2, likes_count: 3, video_count: 4 } }));
  const server = createServer({ env: ENV, fetchImpl, fs });
  const result = await server._registeredTools.list_accounts.handler({}, {});
  assert.equal(JSON.parse(result.content[0].text).accounts[0].follower_count, 9);
});
