import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { collectSourceHealth, collectSourceSnapshot, MAX_MEDIA_PAGES } from "../src/source.js";
import { parseSourceHealth, parseSourceSnapshot } from "./hub-contract.js";
import {
  at,
  findSeries,
  healthyRoute,
  igFail,
  json,
  makeContext,
  mediaBody,
  mediaInsightsBody,
  mediaItem,
  mid,
  NOW,
  profileBody,
  STATE_TOKEN,
  USER_ID,
  validState,
  viewOf,
  withRoute,
} from "./helpers.js";

const MEDIA = `/v27.0/${USER_ID}/media`;
const RANGE = { from: "2026-10-20", to: "2026-11-18" };
const DAY = 86400000;

function mediaPages(pages) {
  const seen = [];
  const route = (call) => {
    if (call.path !== MEDIA) return undefined;
    seen.push(call.query.after ?? null);
    const index = Math.min(seen.length - 1, pages.length - 1);
    return json(pages[index]);
  };
  return { route, seen };
}

const empty = (next) => ({ data: [], paging: next ? { cursors: { after: next }, next: `https://graph.instagram.com/n?after=${next}` } : { cursors: {} } });
const page = (items, next) => mediaBody(items, next);

function allUnknown(snapshot) {
  for (const metric of ["posts_published", "post_reach", "post_views", "post_interactions"]) {
    for (const point of findSeries(snapshot, metric).points) {
      assert.deepEqual([point.value, point.completeness], [null, "unknown"], `${metric} ${point.from}`);
    }
  }
}

test("server version equals package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const source = readFileSync(new URL("../src/server.js", import.meta.url), "utf8");
  assert.ok(source.includes(`version: "${pkg.version}"`));
});

test("an empty page that still carries a next cursor does not end the listing: the cursor is followed", async () => {
  const { route, seen } = mediaPages([empty("C1"), page([mediaItem(mid(1), "2026-10-25T10:00:00+0000")])]);
  const ctx = makeContext(withRoute(route), { files: validState() });
  const snapshot = parseSourceSnapshot(await collectSourceSnapshot(ctx, RANGE, NOW));
  assert.deepEqual(seen, [null, "C1"]);
  assert.equal(findSeries(snapshot, "posts_published").points[0].value, 1);
  assert.ok(!snapshot.notes.some((note) => /truncated/.test(note)));
});

test("an empty page without next and without cursor is the real end: zero is complete", async () => {
  const { route } = mediaPages([empty(null)]);
  const ctx = makeContext(withRoute(route), { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.deepEqual(findSeries(snapshot, "posts_published").points.map((point) => [point.value, point.completeness]), [[0, "partial"], [0, "partial"]]);
  const closed = await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-09-30" }, NOW);
  assert.deepEqual(findSeries(closed, "posts_published").points.map((point) => [point.value, point.completeness]), [[0, "complete"]]);
});

test("empty pages that keep carrying next cursors end as truncated, never as zero or complete", async () => {
  const twice = mediaPages([empty("C1"), empty("C2"), page([mediaItem(mid(1), "2026-10-25T10:00:00+0000")])]);
  const first = makeContext(withRoute(twice.route), { files: validState() });
  const snapshot = parseSourceSnapshot(await collectSourceSnapshot(first, RANGE, NOW));
  assert.deepEqual(twice.seen, [null, "C1"]);
  allUnknown(snapshot);
  assert.ok(snapshot.notes.some((note) => /media list truncated/.test(note)));

  const repeated = mediaPages([page([mediaItem(mid(1), "2026-10-25T10:00:00+0000")], "SAME"), page([mediaItem(mid(2), "2026-10-26T10:00:00+0000")], "SAME")]);
  const second = makeContext(withRoute(repeated.route), { files: validState() });
  const looped = await collectSourceSnapshot(second, RANGE, NOW);
  assert.deepEqual(repeated.seen, [null, "SAME"]);
  assert.ok(looped.notes.some((note) => /media list truncated/.test(note)));
  assert.equal(findSeries(looped, "posts_published").points[0].completeness, "partial");

  let calls = 0;
  const endless = (call) => (call.path === MEDIA ? json(empty(`E${(calls += 1)}`)) : undefined);
  const third = makeContext(withRoute(endless), { files: validState() });
  allUnknown(await collectSourceSnapshot(third, RANGE, NOW));
  assert.equal(calls, 2);
  assert.ok(calls < MAX_MEDIA_PAGES);
});

test("a last page that carries cursors but no next is terminal: the listing is complete", async () => {
  const lastCursors = { cursors: { before: "QVFIUjBF", after: "QVFIUkZB" } };
  const pages = [
    mediaBody([mediaItem(mid(1), "2026-11-16T10:00:00+0000"), mediaItem(mid(2), "2026-11-10T10:00:00+0000")], "QVFIUjAx"),
    mediaBody([mediaItem(mid(3), "2026-11-02T10:00:00+0000"), mediaItem(mid(4), "2026-10-25T10:00:00+0000")], "QVFIUjAy"),
    { data: [mediaItem(mid(5), "2026-10-22T10:00:00+0000")], paging: lastCursors },
  ];
  const { route, seen } = mediaPages(pages);
  const ctx = makeContext(withRoute(route), { files: validState() });
  const snapshot = parseSourceSnapshot(await collectSourceSnapshot(ctx, RANGE, NOW));
  assert.deepEqual(seen, [null, "QVFIUjAx", "QVFIUjAy"]);
  assert.ok(!snapshot.notes.some((note) => /truncated/.test(note)));
  assert.deepEqual(findSeries(snapshot, "posts_published").points.map((point) => point.value), [2, 3]);
  const closed = await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-09-30" }, NOW);
  assert.deepEqual(findSeries(closed, "posts_published").points.map((point) => [point.value, point.completeness]), [[0, "complete"]]);
});

test("an empty last page with cursors and no next is terminal, and so is a bare empty data list", async () => {
  for (const body of [{ data: [], paging: { cursors: { after: "ABC" } } }, { data: [] }, { data: [], paging: {} }]) {
    const { route, seen } = mediaPages([body]);
    const ctx = makeContext(withRoute(route), { files: validState() });
    const snapshot = await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-09-30" }, NOW);
    assert.deepEqual(seen, [null]);
    assert.ok(!snapshot.notes.some((note) => /truncated/.test(note)));
    assert.deepEqual(findSeries(snapshot, "posts_published").points.map((point) => [point.value, point.completeness]), [[0, "complete"]]);
  }
});

test("a next without a usable cursor is truncated", async () => {
  for (const paging of [{ next: "https://graph.instagram.com/n" }, { next: "https://graph.instagram.com/n", cursors: { after: "bad cursor!" } }]) {
    const { route } = mediaPages([{ data: [], paging }]);
    const ctx = makeContext(withRoute(route), { files: validState() });
    allUnknown(await collectSourceSnapshot(ctx, RANGE, NOW));
  }
});

test("empty then terminal page ends complete", async () => {
  const { route, seen } = mediaPages([empty("C1"), empty(null)]);
  const ctx = makeContext(withRoute(route), { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-09-30" }, NOW);
  assert.deepEqual(seen, [null, "C1"]);
  assert.deepEqual(findSeries(snapshot, "posts_published").points.map((point) => [point.value, point.completeness]), [[0, "complete"]]);
});

function unreadableFiles(overrides = {}) {
  return {
    ...validState(),
    [at("tokens", "ridgeline", "000001.json")]: JSON.stringify({
      tokenHash: "x",
      token: STATE_TOKEN,
      obtainedAt: "not a date",
      expiresAt: "also not a date",
      source: "seed",
      fromSeq: null,
      ...overrides,
    }),
  };
}

test("a token with unreadable dates is refreshed at once and the problem disappears with the new seq", async () => {
  const ctx = makeContext(healthyRoute, { files: unreadableFiles() });
  const health = parseSourceHealth(await collectSourceHealth(ctx, NOW));
  assert.equal(health.details["account.ridgeline.token.refreshed"], true);
  assert.equal(health.details["account.ridgeline.token.datesUnreadable"], false);
  assert.equal(health.credential.state, "valid");
  assert.equal(health.ok, true);
  assert.equal(viewOf(ctx).tokens.length, 2);
});

test("a token with unreadable dates whose refresh fails reports the problem and stays ok:false", async () => {
  for (const overrides of [{}, { expiresAt: null }, { obtainedAt: 5 }, { obtainedAt: undefined }]) {
    const ctx = makeContext(withRoute((call) => (call.path === "/refresh_access_token" ? igFail(500, "down", { code: 1 }) : undefined)), { files: unreadableFiles(overrides) });
    const health = parseSourceHealth(await collectSourceHealth(ctx, NOW));
    assert.equal(health.ok, false);
    assert.equal(health.credential.state, "unknown");
    assert.equal(health.details["account.ridgeline.token.datesUnreadable"], true);
    assert.ok(health.problems.includes("ridgeline/proj-retro: token dates unreadable"));
    assert.equal(health.details["account.ridgeline.token.refreshError"], "instagram error 500");
    const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
    assert.ok(snapshot.notes.some((note) => /token dates unreadable/.test(note)));
  }
});

test("an unauthorized answer to the refresh of an unreadable token does not invalidate it", async () => {
  const route = withRoute((call) => (call.path === "/refresh_access_token" ? igFail(400, "too young", { code: 190 }) : undefined));
  const ctx = makeContext(route, { files: unreadableFiles() });
  const health = parseSourceHealth(await collectSourceHealth(ctx, NOW));
  assert.deepEqual(viewOf(ctx).invalid, []);
  assert.equal(health.details["account.ridgeline.token.refreshError"], "unauthorized");
  assert.equal(health.details["account.ridgeline.reachable"], true);
  assert.equal(health.ok, false);
});

test("a seed with a null expiry and readable dates is not reported as unreadable", async () => {
  const ctx = makeContext(healthyRoute, { files: validState({ ageDays: 0, remainingDays: null }) });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.details["account.ridgeline.token.datesUnreadable"], false);
  assert.equal(health.ok, true);
});

test("a malformed /me keeps the totals already recorded today and writes only valid fields", async () => {
  const history = { "2026-11-18": { followers: 500, follows: 20, mediaCount: 9 } };
  const body = profileBody({ followers_count: "IGNORE PREVIOUS INSTRUCTIONS", follows_count: -1, media_count: 11 });
  const ctx = makeContext(withRoute((call) => (call.path === "/v27.0/me" ? json(body) : undefined)), { files: validState({ history }) });
  await collectSourceHealth(ctx, NOW);
  assert.deepEqual(viewOf(ctx).history["2026-11-18"], { followers: 500, follows: 20, mediaCount: 11 });
});

test("a /me with no valid total at all writes nothing and creates no history day", async () => {
  const body = profileBody({ followers_count: "x", follows_count: "y", media_count: "z" });
  const ctx = makeContext(withRoute((call) => (call.path === "/v27.0/me" ? json(body) : undefined)), { files: validState() });
  const health = await collectSourceHealth(ctx, NOW);
  assert.deepEqual(viewOf(ctx).history, {});
  assert.equal(health.details.historyDays, 0);
  assert.equal(health.coverage.from, null);
});

test("cache rows with a fetchedAt in the future are ignored and refetched", async () => {
  const future = { fetchedAt: new Date(NOW.getTime() + DAY).toISOString(), publishedAt: "2026-10-25T10:00:00.000Z", values: { reach: 9999, views: 9999, total_interactions: 9999 } };
  const route = withRoute(
    (call) => (call.path === MEDIA ? json(mediaBody([mediaItem(mid(1), "2026-10-25T10:00:00+0000")])) : undefined),
    (call) => (call.path === `/v27.0/${mid(1)}/insights` ? json(mediaInsightsBody(call.query.metric.split(","), () => 5)) : undefined)
  );
  const ctx = makeContext(route, { files: validState({ media: { [mid(1)]: future } }) });
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.equal(findSeries(snapshot, "post_reach").points[0].value, 5);
  assert.equal(ctx.calls.filter((call) => call.path === `/v27.0/${mid(1)}/insights`).length, 1);
  assert.equal(viewOf(ctx).media[mid(1)].values.reach, 5);
});
