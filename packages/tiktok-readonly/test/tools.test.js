import { test } from "node:test";
import assert from "node:assert/strict";
import { registerTools } from "../src/tools.js";
import {
  ACCESS,
  ACCOUNTS,
  apiFail,
  apiOk,
  assertHealthShape,
  assertSnapshotShape,
  healthyRoute,
  makeContext,
  makeFakeServer,
  NOW,
  parseText,
  video,
} from "./helpers.js";

function setup(route, options = {}) {
  const ctx = makeContext(route, options);
  const server = makeFakeServer();
  registerTools(server, { api: ctx.api, store: ctx.store, tokens: ctx.tokens, config: ctx.config, now: () => NOW });
  return { ...ctx, server };
}

test("the four tools are registered with descriptions", () => {
  const { server } = setup(healthyRoute);
  assert.deepEqual([...server.tools.keys()].sort(), ["list_accounts", "list_videos", "source_health", "source_snapshot"]);
  for (const tool of server.tools.values()) assert.ok(tool.description.length > 20);
});

test("list_accounts returns totals only and reports per account failures", async () => {
  const { server } = setup((call) =>
    call.headers.Authorization === `Bearer ${ACCESS}` && call.path === "/v2/user/info/"
      ? apiOk({ user: { follower_count: 1, following_count: 2, likes_count: 3, video_count: 4, display_name: "Someone", avatar_url: "x", bio_description: "bio" } })
      : apiFail(500, "internal_error", "down")
  );
  const output = parseText(await server.call("list_accounts"));
  assert.equal(output.accounts.length, 2);
  assert.deepEqual(output.accounts[0], { key: "retro", project: "proj-retro", follower_count: 1, following_count: 2, likes_count: 3, video_count: 4 });
  const text = JSON.stringify(output);
  assert.ok(!text.includes("Someone") && !text.includes("bio"));

  const failing = setup(() => apiFail(500, "internal_error", `boom ${ACCESS}`));
  const failed = parseText(await failing.server.call("list_accounts"));
  assert.match(failed.accounts[0].error, /tiktok error 500/);
  assert.ok(!JSON.stringify(failed).includes(ACCESS));
});

test("list_videos returns metrics only, resolves accounts by key or unique project and forwards paging", async () => {
  const { server, calls } = setup((call) =>
    apiOk({ videos: [video("2026-11-10T10:00:00Z"), video("2026-11-09T10:00:00Z")], cursor: 42, has_more: true })
  );
  const output = parseText(await server.call("list_videos", { account: "retro", limit: 5, cursor: 7, max_pages: 1 }));
  assert.equal(output.key, "retro");
  assert.equal(output.count, 2);
  assert.equal(output.hasMore, true);
  assert.equal(output.nextCursor, 42);
  assert.equal(output.videos[0].create_time, "2026-11-10T10:00:00.000Z");
  assert.ok(!JSON.stringify(output).includes("secret"));
  assert.deepEqual(calls[0].json, { max_count: 5, cursor: 7 });
  const byProject = parseText(await server.call("list_videos", { account: "proj-imag", limit: 20, max_pages: 1 }));
  assert.equal(byProject.key, "imag");
});

test("list_videos refuses accounts that are not configured and ambiguous project labels", async () => {
  const { server, calls } = setup(healthyRoute);
  const unknown = await server.call("list_videos", { account: "ghost", limit: 20, max_pages: 1 });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /not configured. Configured: retro, imag/);
  assert.equal(calls.length, 0);

  const shared = setup(healthyRoute, { accounts: [{ ...ACCOUNTS[0], project: "same" }, { ...ACCOUNTS[1], project: "same" }] });
  const ambiguous = await shared.server.call("list_videos", { account: "same", limit: 20, max_pages: 1 });
  assert.match(ambiguous.content[0].text, /matches several accounts/);
});

test("list_videos surfaces api errors without secrets", async () => {
  const { server } = setup(() => apiFail(500, "internal_error", `boom ${ACCESS}`));
  const result = await server.call("list_videos", { account: "retro", limit: 20, max_pages: 1 });
  assert.equal(result.isError, true);
  assert.ok(!result.content[0].text.includes(ACCESS));
});

test("source_health and source_snapshot return contract documents", async () => {
  const { server } = setup(healthyRoute);
  const health = parseText(await server.call("source_health"));
  assertHealthShape(health);
  assert.equal(health.ok, true);
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assertSnapshotShape(snapshot);
  assert.equal(snapshot.series.length, 16);
});

test("source tools report invalid input as tool errors", async () => {
  const { server } = setup(healthyRoute);
  const snapshot = await server.call("source_snapshot", { from: "bad", to: "2026-11-18" });
  assert.equal(snapshot.isError, true);
  assert.match(snapshot.content[0].text, /Invalid from/);
});

test("a thrown error inside source_health becomes a tool error", async () => {
  const ctx = makeContext(healthyRoute);
  const server = makeFakeServer();
  const brokenConfig = { ...ctx.config, accounts: null };
  registerTools(server, { api: ctx.api, store: ctx.store, tokens: ctx.tokens, config: brokenConfig });
  const health = await server.call("source_health");
  assert.equal(health.isError, true);
});
