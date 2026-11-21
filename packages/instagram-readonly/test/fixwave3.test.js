import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { parseSourceHealth, parseSourceSnapshot } from "./hub-contract.js";
import {
  at,
  findSeries,
  healthyRoute,
  igFail,
  json,
  makeContext,
  makeFs,
  mediaBody,
  mediaItem,
  mid,
  NOW,
  profileBody,
  STATE_DIR,
  STATE_TOKEN,
  USER_ID,
  validState,
  viewOf,
  withRoute,
} from "./helpers.js";
import { createStore } from "../src/store.js";

const MEDIA = `/v27.0/${USER_ID}/media`;
const MONTHLY = ["posts_published", "post_reach", "post_views", "post_interactions"];
const DAY = 86400000;

function listing(pages) {
  return (call) => {
    if (call.path !== MEDIA) return undefined;
    const index = call.query.after ? Number(call.query.after.slice(1)) : 0;
    return json(pages[index]);
  };
}

function unknownMonths(snapshot, from) {
  for (const metric of MONTHLY) {
    for (const point of findSeries(snapshot, metric).points.filter((item) => item.from <= from)) {
      assert.deepEqual([point.value, point.completeness], [null, "unknown"], `${metric} ${point.from}`);
    }
  }
}

function stamp(ms) {
  return new Date(ms).toISOString().replace(".000Z", "+0000");
}

test("361 posts cut on the 1st: the month holding the oldest fetched post and every earlier month are unknown", async () => {
  const newest = Date.UTC(2026, 10, 17, 23);
  const oldestFetched = Date.UTC(2026, 9, 1, 20);
  const step = Math.floor((newest - oldestFetched) / 299);
  const items = [];
  for (let index = 0; index < 361; index++) {
    const ms = index <= 299 ? newest - index * step : oldestFetched - (index - 299) * 3600000;
    items.push(mediaItem(mid(index + 1), stamp(ms)));
  }
  const pages = [];
  for (let index = 0; index < items.length; index += 50) {
    const chunk = items.slice(index, index + 50);
    pages.push(mediaBody(chunk, index + 50 < items.length ? `P${pages.length + 1}` : null));
  }
  const ctx = makeContext(withRoute(listing(pages)), { files: validState() });
  const snapshot = parseSourceSnapshot(await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-11-18" }, NOW));
  assert.ok(snapshot.notes.some((note) => /media list truncated at 300 posts/.test(note)));
  unknownMonths(snapshot, "2026-10-01");
  const published = findSeries(snapshot, "posts_published").points;
  assert.equal(published.length, 3);
  assert.equal(published[2].completeness, "partial");
  assert.ok(published[2].value > 0);
});

test("the Oct 1 cut with unreadable paging makes October and earlier unknown", async () => {
  const items = [];
  for (let index = 0; index < 20; index++) items.push(mediaItem(mid(index + 1), stamp(Date.UTC(2026, 9, 31, 12) - index * 36 * 3600000)));
  items.push(mediaItem(mid(100), stamp(Date.UTC(2026, 9, 1, 3))));
  const pages = [{ data: items, paging: { next: "https://graph.instagram.com/next" } }];
  const ctx = makeContext(withRoute(listing(pages)), { files: validState() });
  const snapshot = parseSourceSnapshot(await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-11-18" }, NOW));
  unknownMonths(snapshot, "2026-10-01");
  assert.ok(snapshot.notes.some((note) => /media list truncated/.test(note)));
});

test("a truncated listing in ascending order makes every month unknown", async () => {
  const pages = [{ data: [mediaItem(mid(1), "2026-10-25T10:00:00+0000"), mediaItem(mid(2), "2026-10-26T10:00:00+0000"), mediaItem(mid(3), "2026-11-05T10:00:00+0000")], paging: { next: "https://graph.instagram.com/next" } }];
  const ctx = makeContext(withRoute(listing(pages)), { files: validState() });
  const snapshot = parseSourceSnapshot(await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-11-18" }, NOW));
  unknownMonths(snapshot, "2026-11-01");
  assert.ok(snapshot.notes.some((note) => /not newest-first/.test(note)));
});

test("a truncated listing that goes out of order across pages makes every month unknown", async () => {
  const pages = [
    mediaBody([mediaItem(mid(1), "2026-11-16T10:00:00+0000"), mediaItem(mid(2), "2026-11-10T10:00:00+0000")], "P1"),
    { data: [mediaItem(mid(3), "2026-11-12T10:00:00+0000"), mediaItem(mid(4), "2026-10-25T10:00:00+0000")], paging: { next: "x" } },
  ];
  const ctx = makeContext(withRoute(listing(pages)), { files: validState() });
  const snapshot = parseSourceSnapshot(await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-11-18" }, NOW));
  unknownMonths(snapshot, "2026-11-01");
});

test("equal timestamps keep a truncated listing ordered", async () => {
  const same = "2026-11-10T10:00:00+0000";
  const pages = [{ data: [mediaItem(mid(1), same), mediaItem(mid(2), same), mediaItem(mid(3), "2026-11-09T10:00:00+0000")], paging: { next: "x" } }];
  const ctx = makeContext(withRoute(listing(pages)), { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-10", to: "2026-11-18" }, NOW);
  assert.deepEqual(findSeries(snapshot, "posts_published").points.map((point) => [point.value, point.completeness]), [[2, "partial"]]);
  assert.ok(!snapshot.notes.some((note) => /not newest-first/.test(note)));
});

test("a complete listing needs no ordering assumption", async () => {
  const pages = [mediaBody([mediaItem(mid(1), "2026-10-25T10:00:00+0000"), mediaItem(mid(2), "2026-10-05T10:00:00+0000"), mediaItem(mid(3), "2026-10-26T10:00:00+0000")])];
  const ctx = makeContext(withRoute(listing(pages)), { files: validState() });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.deepEqual(findSeries(snapshot, "posts_published").points.map((point) => [point.value, point.completeness]), [[3, "complete"]]);
  assert.ok(!snapshot.notes.some((note) => /truncated|newest-first/.test(note)));
});

test("totals merge re-reads the file right before the rename and keeps valid values it does not have", async () => {
  const clock = { now: NOW };
  const fs = makeFs({}, { clock });
  const target = at("history", "acc", "2026-11-18.json");
  const originalWrite = fs.writeFile.bind(fs);
  let raced = false;
  fs.writeFile = async (file, data, options) => {
    await originalWrite(file, data, options);
    if (!raced && file.endsWith(".tmp")) {
      raced = true;
      fs.files.set(target, JSON.stringify({ followers: 400, follows: 7, mediaCount: null }));
    }
  };
  const store = createStore({ dir: STATE_DIR, fs, sleep: async () => {}, now: () => NOW.getTime(), pid: 1, random: () => "r" });
  await store.recordTotals("acc", "2026-11-18", { followers: 500, follows: null, mediaCount: 9 });
  assert.equal(raced, true);
  assert.deepEqual(JSON.parse(fs.files.get(target)), { followers: 500, follows: 7, mediaCount: 9 });
  assert.ok(![...fs.files.keys()].some((name) => name.endsWith(".tmp")));
});

test("a /me missing an expected count key is a counted note and a health detail, never silent", async () => {
  const body = profileBody();
  delete body.followers_count;
  body.media_count = null;
  const ctx = makeContext(withRoute((call) => (call.path === "/v27.0/me" ? json(body) : undefined)), { files: validState() });
  const health = parseSourceHealth(await collectSourceHealth(ctx, NOW));
  assert.equal(health.details["account.ridgeline.profileFieldsMissing"], "followers_count,media_count");
  assert.equal(health.details["account.ridgeline.followers"], null);
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-11-10", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /profile fields missing \(followers_count, media_count\)/.test(note)));
  assert.equal(findSeries(snapshot, "followers").points.at(-1).value, null);
  const whole = parseSourceHealth(await collectSourceHealth(makeContext(healthyRoute, { files: validState() }), NOW));
  assert.equal(whole.details["account.ridgeline.profileFieldsMissing"], null);
});

test("history files dated after tomorrow are ignored by coverage and reads, today and tomorrow are kept", async () => {
  const files = {
    ...validState({ history: { "2026-11-17": { followers: 1, follows: 1, mediaCount: 1 }, "2026-11-19": { followers: 2, follows: 2, mediaCount: 2 }, "2026-11-20": { followers: 3, follows: 3, mediaCount: 3 }, "2099-01-01": { followers: 4, follows: 4, mediaCount: 4 } } }),
  };
  const ctx = makeContext(healthyRoute, { files });
  const health = parseSourceHealth(await collectSourceHealth(ctx, NOW));
  assert.deepEqual(health.coverage, { from: "2026-11-17", to: "2026-11-19" });
  assert.equal(health.details.historyDays, 3);
  assert.deepEqual(Object.keys(await ctx.store.readHistory("ridgeline", ["2026-11-17", "2026-11-19", "2026-11-20", "2099-01-01"])).sort(), ["2026-11-17", "2026-11-19"]);
});

test("a token obtainedAt dated after now plus one day is unreadable and refreshed at once", async () => {
  const future = (ms) => ({
    ...validState(),
    [at("tokens", "ridgeline", "000001.json")]: JSON.stringify({ tokenHash: "x", token: STATE_TOKEN, obtainedAt: new Date(NOW.getTime() + ms).toISOString(), expiresAt: new Date(NOW.getTime() + 40 * DAY).toISOString(), source: "refresh", fromSeq: null }),
  });
  const failing = withRoute((call) => (call.path === "/refresh_access_token" ? igFail(500, "down", { code: 1 }) : undefined));
  const bad = makeContext(failing, { files: future(2 * DAY) });
  const health = parseSourceHealth(await collectSourceHealth(bad, NOW));
  assert.equal(health.details["account.ridgeline.token.datesUnreadable"], true);
  assert.ok(health.problems.includes("ridgeline/proj-retro: token dates unreadable"));
  assert.equal(health.ok, false);
  const fixed = makeContext(healthyRoute, { files: future(2 * DAY) });
  const recovered = parseSourceHealth(await collectSourceHealth(fixed, NOW));
  assert.equal(recovered.details["account.ridgeline.token.refreshed"], true);
  assert.equal(recovered.details["account.ridgeline.token.datesUnreadable"], false);
  assert.equal(recovered.ok, true);
  assert.equal(viewOf(fixed).tokens.length, 2);
  const tolerated = makeContext(failing, { files: future(12 * 3600000) });
  const fine = parseSourceHealth(await collectSourceHealth(tolerated, NOW));
  assert.equal(fine.details["account.ridgeline.token.datesUnreadable"], false);
});
