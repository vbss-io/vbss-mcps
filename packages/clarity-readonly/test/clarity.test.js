import assert from "node:assert/strict";
import test from "node:test";
import { extractDevices, extractTotals, parseBlocks } from "../src/clarity.js";
import { devicePayload, totalsPayload } from "./helpers.js";

test("parseBlocks converts string numbers in every metric block", () => {
  const blocks = parseBlocks(totalsPayload());
  const byName = Object.fromEntries(blocks.map((block) => [block.metric, block.rows]));
  assert.deepEqual(byName.Traffic[0], {
    totalSessionCount: 1200,
    totalBotSessionCount: 100,
    distinctUserCount: 900,
    PagesPerSessionPercentage: 1.75,
  });
  assert.deepEqual(byName.ScrollDepth[0], { averageScrollDepth: 55.5 });
  assert.deepEqual(byName.EngagementTime[0], { totalTime: 40, activeTime: 20 });
  for (const name of ["DeadClickCount", "RageClickCount", "QuickbackClick", "ExcessiveScroll", "ScriptErrorCount", "ErrorClickCount"]) {
    assert.equal(typeof byName[name][0].sessionsCount, "number");
    assert.equal(typeof byName[name][0].subTotal, "number");
  }
});

test("parseBlocks strips URL query strings and drops page titles", () => {
  const blocks = parseBlocks(totalsPayload());
  const popular = blocks.find((block) => block.metric === "PopularPages");
  assert.deepEqual(popular.rows[0], { url: "https://example.test/pricing", visitsCount: 321 });
});

test("parseBlocks ignores malformed blocks and tolerates missing information", () => {
  const blocks = parseBlocks([null, { foo: 1 }, { metricName: "Traffic" }, { metricName: "Device", information: [{ Device: "PC" }] }]);
  assert.deepEqual(blocks, [
    { metric: "Traffic", rows: [] },
    { metric: "Device", rows: [{ Device: "PC" }] },
  ]);
  assert.throws(() => parseBlocks({ not: "array" }), /expected an array/);
});

test("extractTotals maps each documented field to a snapshot metric", () => {
  assert.deepEqual(extractTotals(parseBlocks(totalsPayload())), {
    sessions: 1200,
    users: 900,
    bot_sessions: 100,
    pages_per_session: 1.75,
    scroll_depth_avg: 55.5,
    engagement_time_active: 20,
    dead_clicks: 12,
    rage_clicks: 7,
    quick_backs: 6,
    excessive_scrolls: 3,
    script_errors: 9,
    error_clicks: 2,
  });
});

test("extractTotals accepts the distantUserCount spelling and leaves absent metrics null", () => {
  const totals = extractTotals(parseBlocks([{ metricName: "traffic", information: [{ totalSessionCount: "5", distantUserCount: "4" }] }]));
  assert.equal(totals.sessions, 5);
  assert.equal(totals.users, 4);
  assert.equal(totals.dead_clicks, null);
  assert.equal(totals.scroll_depth_avg, null);
  const empty = extractTotals([]);
  assert.ok(Object.values(empty).every((value) => value === null));
});

test("extractDevices sums sessions per sanitized device name", () => {
  assert.deepEqual(extractDevices(parseBlocks(devicePayload())), { PC: 700, Mobile: 450, Tablet: 50 });
  const odd = parseBlocks([
    {
      metricName: "Traffic",
      information: [
        { totalSessionCount: "1", Device: "Smart TV" },
        { totalSessionCount: "2", Device: "Smart TV" },
        { totalSessionCount: "3" },
        { Device: "Ignored" },
      ],
    },
  ]);
  assert.deepEqual(extractDevices(odd), { Smart_TV: 3, Unknown: 3, Ignored: null });
  assert.equal(extractDevices([]), null);
});

test("extractDevices keeps an unparsable device row unknown even when other rows of the same device parse", () => {
  const blocks = parseBlocks([
    {
      metricName: "Traffic",
      information: [
        { totalSessionCount: "oops", Device: "PC" },
        { totalSessionCount: "5", Device: "PC" },
        { totalSessionCount: "7", Device: "Mobile" },
        { totalSessionCount: "4", Device: "Tablet" },
        { totalSessionCount: "x", Device: "Tablet" },
      ],
    },
  ]);
  assert.deepEqual(extractDevices(blocks), { PC: null, Mobile: 7, Tablet: null });
});
