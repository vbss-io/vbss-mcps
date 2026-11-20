import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/server.js";
import { registerTools } from "../src/tools.js";
import {
  ACCOUNTS,
  assertHealthShape,
  assertSnapshotShape,
  healthyRoute,
  igFail,
  insightsOnly,
  json,
  makeContext,
  makeFakeServer,
  makeFetch,
  makeFs,
  mediaBody,
  mediaInsightsBody,
  mediaItem,
  NOW,
  parseText,
  SEED,
  seededState,
  STATE_FILE,
  STATE_TOKEN,
  TWO_ACCOUNTS,
  SEED_B,
  USER_ID,
  findSeries,
  validState,
  withRoute,
} from "./helpers.js";

function register(route, options = {}) {
  const ctx = makeContext(route, { files: validState(), ...options });
  const server = makeFakeServer();
  registerTools(server, { ctx, now: () => NOW });
  return { server, ctx };
}

test("registers the five tools", () => {
  const { server } = register(healthyRoute);
  assert.deepEqual([...server.tools.keys()].sort(), ["account_insights", "list_accounts", "list_media", "source_health", "source_snapshot"]);
});

test("list_accounts returns profile totals and reports a failing account inline", async () => {
  const route = withRoute((call) => (call.query.access_token === "IGAAstate-b-1234567890abcdef" ? igFail(400, `denied access_token=${STATE_TOKEN}`) : undefined));
  const first = JSON.parse(Object.values(validState())[0]);
  const second = JSON.parse(Object.values(validState({ key: "indigo", seed: SEED_B, token: "IGAAstate-b-1234567890abcdef" }))[0]);
  const files = { [STATE_FILE]: JSON.stringify({ version: 1, accounts: { ...first.accounts, ...second.accounts } }) };
  const { server } = register(route, { accounts: TWO_ACCOUNTS, files });
  const { accounts } = parseText(await server.call("list_accounts"));
  assert.deepEqual(accounts[0], {
    key: "ridgeline",
    project: "proj-retro",
    username: "ridgeline.example.org",
    account_type: "BUSINESS",
    followers_count: 1200,
    follows_count: 80,
    media_count: 42,
  });
  assert.equal(accounts[1].key, "indigo");
  assert.match(accounts[1].error, /HTTP 400/);
  assert.ok(!JSON.stringify(accounts).includes(STATE_TOKEN));
});

test("account_insights returns daily points per metric and notes about clamping", async () => {
  const { server, ctx } = register(healthyRoute);
  const result = await server.call("account_insights", {
    account: "ridgeline",
    metrics: ["reach", "follower_count", "reach"],
    since: "2026-11-15",
    until: "2026-11-25",
  });
  const output = parseText(result);
  assert.equal(output.account, "ridgeline");
  assert.equal(output.project, "proj-retro");
  assert.equal(output.metrics.length, 2);
  const reach = output.metrics.find((item) => item.metric === "reach");
  assert.equal(reach.until, "2026-11-18");
  assert.deepEqual(reach.points.map((point) => point.day), ["2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18"]);
  assert.match(reach.notes[0], /until clamped/);
  const followers = output.metrics.find((item) => item.metric === "follower_count");
  assert.equal(followers.until, "2026-11-17");
  assert.equal(followers.source, "time_series");
  assert.equal(ctx.calls.filter((call) => call.query.metric === "reach").length, 1);
});

test("account_insights refuses windows over 30 days and removed or unknown metrics", async () => {
  const { server, ctx } = register(healthyRoute);
  const wide = await server.call("account_insights", { account: "ridgeline", metrics: ["reach"], since: "2026-09-01", until: "2026-11-18" });
  assert.equal(wide.isError, true);
  assert.match(wide.content[0].text, /at most 30 days per insights query/);
  const impressions = await server.call("account_insights", { account: "ridgeline", metrics: ["impressions"] });
  assert.equal(impressions.isError, true);
  assert.match(impressions.content[0].text, /"impressions" is not available: deprecated/);
  const views = await server.call("account_insights", { account: "ridgeline", metrics: ["profile_views"] });
  assert.match(views.content[0].text, /removed from account insights/);
  const unknown = await server.call("account_insights", { account: "ridgeline", metrics: ["bogus"] });
  assert.match(unknown.content[0].text, /Unknown metric "bogus"/);
  assert.equal(ctx.calls.length, 0);
});

test("account_insights reports a failing metric inline and resolves accounts by project label", async () => {
  const { server } = register(withRoute(insightsOnly("views", () => igFail(400, `nope ${STATE_TOKEN}`))));
  const output = parseText(await server.call("account_insights", { account: "proj-retro", metrics: ["views", "reach"], since: "2026-11-10", until: "2026-11-12" }));
  assert.match(output.metrics[0].error, /HTTP 400/);
  assert.ok(!JSON.stringify(output).includes(STATE_TOKEN));
  assert.equal(output.metrics[1].points.length, 3);
});

test("account_insights surfaces an expired token as an error with the fix", async () => {
  const { server } = register(withRoute(insightsOnly("reach", () => igFail(400, "Session has expired", { code: 190 }))));
  const result = await server.call("account_insights", { account: "ridgeline", metrics: ["reach"], since: "2026-11-10", until: "2026-11-12" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /generate a new token/);
});

test("account resolution rejects unknown and ambiguous accounts", async () => {
  const { server } = register(healthyRoute);
  const unknown = await server.call("list_media", { account: "nobody", limit: 5 });
  assert.match(unknown.content[0].text, /Account "nobody" is not configured. Configured: ridgeline/);
  const twin = makeContext(healthyRoute, { accounts: [ACCOUNTS[0], { ...TWO_ACCOUNTS[1], project: "proj-retro" }] });
  const fake = makeFakeServer();
  registerTools(fake, { ctx: twin, now: () => NOW });
  const ambiguous = await fake.call("list_media", { account: "proj-retro", limit: 5 });
  assert.match(ambiguous.content[0].text, /matches several accounts/);
});

test("list_media returns metadata and insights without captions or other people's data", async () => {
  const items = [
    { ...mediaItem("m1", "2026-11-16T10:00:00+0000"), caption: "private caption", username: "other_person" },
    mediaItem("m2", "2026-11-10T10:00:00+0000", { media_type: "CAROUSEL_ALBUM" }),
  ];
  const route = withRoute(
    (call) => (call.path === `/v27.0/${USER_ID}/media` ? json(mediaBody(items, "NEXT")) : undefined),
    (call) => {
      if (call.path === "/v27.0/m2/insights") {
        const metrics = call.query.metric.split(",");
        if (metrics.length > 1) return igFail(400, "unsupported");
        if (metrics[0] === "views") return igFail(400, "views unsupported for albums");
        return json(mediaInsightsBody(metrics, () => 3));
      }
      return undefined;
    }
  );
  const { server, ctx } = register(route);
  const output = parseText(await server.call("list_media", { account: "ridgeline", limit: 2, since: "2026-11-01" }));
  assert.equal(output.count, 2);
  assert.equal(output.moreAvailable, true);
  assert.deepEqual(Object.keys(output.media[0]).sort(), ["comments_count", "id", "insights", "like_count", "media_product_type", "media_type", "permalink", "timestamp", "unsupported_insights"]);
  assert.equal(output.media[0].insights.reach, 100);
  assert.deepEqual(output.media[0].unsupported_insights, []);
  assert.deepEqual(output.media[1].insights, { reach: 3, views: null, saved: 3, shares: 3, total_interactions: 3 });
  assert.deepEqual(output.media[1].unsupported_insights, ["views"]);
  assert.ok(!JSON.stringify(output).includes("private caption"));
  assert.ok(!JSON.stringify(output).includes("other_person"));
  const mediaCall = ctx.calls.find((call) => call.path === `/v27.0/${USER_ID}/media`);
  assert.equal(mediaCall.query.limit, "2");
  assert.equal(Number(mediaCall.query.since), Date.parse("2026-11-01T00:00:00Z") / 1000);
});

test("list_media skips insights for an empty metric list, validates metrics and the limit", async () => {
  const { server, ctx } = register(healthyRoute);
  const bare = parseText(await server.call("list_media", { account: "ridgeline", limit: 2, metrics: [] }));
  assert.equal(bare.media[0].insights, undefined);
  assert.ok(!ctx.calls.some((call) => call.path.endsWith("/insights") && call.path.includes("/m")));
  const bad = await server.call("list_media", { account: "ridgeline", limit: 2, metrics: ["impressions"] });
  assert.match(bad.content[0].text, /not available/);
  const unknown = await server.call("list_media", { account: "ridgeline", limit: 2, metrics: ["bogus"] });
  assert.match(unknown.content[0].text, /Unknown metric/);
  const badDay = await server.call("list_media", { account: "ridgeline", limit: 2, since: "nope" });
  assert.match(badDay.content[0].text, /Invalid since/);
  const tool = server.tools.get("list_media");
  assert.equal(tool.schema.limit.safeParse(51).success, false);
  assert.equal(tool.schema.limit.safeParse(50).success, true);
  assert.equal(tool.schema.limit.parse(undefined), 10);
});

test("list_media keeps a post when its insights call fails and fails on an expired token", async () => {
  const flaky = register(withRoute((call) => (call.path === "/v27.0/m1/insights" ? new Response("boom", { status: 500 }) : undefined)));
  const output = parseText(await flaky.server.call("list_media", { account: "ridgeline", limit: 2 }));
  assert.match(output.media[0].insights_error, /HTTP 500/);
  assert.equal(output.media[1].insights.reach, 100);
  const expired = register(withRoute((call) => (call.path === "/v27.0/m1/insights" ? igFail(400, "Session has expired", { code: 190 }) : undefined)));
  const result = await expired.server.call("list_media", { account: "ridgeline", limit: 2 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /generate a new token/);
});

test("source_health and source_snapshot tools return contract v1 documents", async () => {
  const { server } = register(healthyRoute);
  const health = parseText(await server.call("source_health"));
  assertHealthShape(health);
  assert.equal(health.ok, true);
  const snapshot = parseText(await server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assertSnapshotShape(snapshot);
  assert.ok(snapshot.series.length > 0);
  assert.ok(!JSON.stringify(snapshot).includes(STATE_TOKEN));
});

test("source tools turn unexpected failures into redacted error results", async () => {
  const { server } = register(healthyRoute);
  const badRange = await server.call("source_snapshot", { from: "2026-11-18", to: "2026-11-01" });
  assert.equal(badRange.isError, true);
  assert.match(badRange.content[0].text, /before from/);
});

test("a corrupt state file makes source_health report ok false with a problem and the snapshot carry notes, never an error", async () => {
  const corrupt = register(healthyRoute, { files: { [STATE_FILE]: "{broken" } });
  const health = parseText(await corrupt.server.call("source_health"));
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
  assert.ok(health.problems.some((problem) => /state file is not valid JSON/.test(problem)));
  assert.equal(health.details["account.ridgeline.reachable"], false);
  const snapshot = parseText(await corrupt.server.call("source_snapshot", { from: "2026-11-01", to: "2026-11-18" }));
  assertSnapshotShape(snapshot);
  assert.ok(snapshot.notes.some((note) => /state file is not valid JSON/.test(note)));
  assert.equal(snapshot.notes.filter((note) => /state file is not valid JSON/.test(note)).length, 1);
  assert.ok(findSeries(snapshot, "followers").points.every((point) => point.value === null && point.completeness === "unknown"));
  assert.ok(!corrupt.ctx.calls.length);
  assert.equal(corrupt.ctx.fs.files.get(STATE_FILE), "{broken");
});

test("the state file path never leaks into tool output", async () => {
  const ctx = makeContext(healthyRoute, { files: { [STATE_FILE]: "{broken" } });
  const server = makeFakeServer();
  registerTools(server, { ctx, now: () => NOW });
  const result = await server.call("list_accounts");
  assert.ok(!JSON.stringify(result).includes("ig-test"));
});

test("createServer wires config, state and tools end to end over MCP", async () => {
  const { fetchImpl, calls } = makeFetch(healthyRoute);
  const fs = makeFs(seededState({}));
  const server = createServer({
    env: { INSTAGRAM_ACCOUNTS: "ridgeline:proj-retro", INSTAGRAM_RIDGELINE_TOKEN: SEED, INSTAGRAM_STATE_FILE: STATE_FILE },
    fetchImpl,
    fs,
    now: () => NOW,
    sleep: async () => {},
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), ["account_insights", "list_accounts", "list_media", "source_health", "source_snapshot"]);
  const result = await client.callTool({ name: "list_accounts", arguments: {} });
  assert.equal(JSON.parse(result.content[0].text).accounts[0].username, "ridgeline.example.org");
  assert.ok(!calls.some((call) => call.path === "/refresh_access_token"));
  assert.equal(JSON.parse(fs.files.get(STATE_FILE)).accounts.ridgeline.seedHash.length, 64);
  await client.close();
});

test("createServer fails fast without the token or the state file", () => {
  assert.throws(() => createServer({ env: { INSTAGRAM_ACCOUNTS: "a:b", INSTAGRAM_STATE_FILE: STATE_FILE } }), /INSTAGRAM_A_TOKEN/);
  assert.throws(() => createServer({ env: { INSTAGRAM_ACCOUNTS: "a:b", INSTAGRAM_A_TOKEN: "tok-aaaa" } }), /INSTAGRAM_STATE_FILE/);
});
