import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregatePages,
  aggregateQueries,
  assignGroup,
  dayList,
  enrichWindows,
  positionBucket,
  summarizeGroups,
  summarizeMovers,
  summarizeOpportunities,
  summarizePositionBuckets,
} from "../src/analytics.js";
import { collectSourceSnapshot } from "../src/source.js";
import { createGlobMatcher, matchSegments } from "../src/glob.js";
import { createEnv, jsonResponse, TEST_TOKEN } from "./helpers.js";

const glob = (pattern) => createGlobMatcher([pattern], "g");


const ACME = { siteUrl: "https://www.acme.test/", project: "acme-site" };
const PERIOD = { from: "2026-11-01", to: "2026-11-18" };
const DAYS = dayList(new Date("2026-11-01T00:00:00Z"), new Date("2026-11-18T00:00:00Z"));

function make(config, api) {
  return createEnv({ sites: [ACME], extraConfig: { features: new Set(), ...config }, api });
}

function row(keys, clicks, impressions, ctr = 0.1, position = 5) {
  return { keys, clicks, impressions, ctr, position };
}

function dailyRows(extraKey, perDay) {
  return DAYS.slice(0, 17).flatMap((day) => perDay(day).map((entry) => row(extraKey === null ? [day] : [day, entry.key], entry.clicks, entry.impressions, entry.ctr ?? 0.1, entry.position ?? 5)));
}

function find(snapshot, metric, dimensions) {
  return snapshot.series.find(
    (entry) => entry.metric === metric && Object.entries(dimensions).every(([key, value]) => entry.dimensions[key] === value)
  );
}

function byKind(call) {
  const dims = call.body.dimensions.join(",");
  return { dims, body: call.body };
}

function baseApi(extra) {
  return async (call) => {
    if (call.method === "GET") return extra(call, "", undefined);
    const { dims, body } = byKind(call);
    if (dims === "" && !body.dimensionFilterGroups) return { rows: [row([], 10, 100, 0.1, 5)] };
    if (body.rowLimit === 12) {
      return { rows: [], metadata: { first_incomplete_date: "2026-11-17" } };
    }
    return extra(call, dims, body);
  };
}

test("device series carry daily points, mark days from the API first incomplete date and fill real zero days", async () => {
  const env = make(
    { features: new Set(["devices"]) },
    baseApi((call, dims) => {
      assert.equal(dims, "date,device");
      assert.equal(call.body.dataState, "all");
      assert.equal(call.body.rowLimit, 25000);
      return {
        rows: dailyRows("device", (day) => [
          { key: "DESKTOP", clicks: 4, impressions: 40 },
          { key: "MOBILE", clicks: 6, impressions: 60 },
          ...(day === "2026-11-05" ? [] : [{ key: "TABLET", clicks: 1, impressions: 5 }]),
        ]),
      };
    })
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const desktop = find(snapshot, "clicks", { project: "acme-site", device: "DESKTOP" });
  assert.equal(desktop.unit, "clicks");
  assert.equal(desktop.points.length, 18);
  assert.deepEqual(desktop.points[0], { from: "2026-11-01", to: "2026-11-01", value: 4, completeness: "complete" });
  assert.deepEqual(desktop.points[15], { from: "2026-11-16", to: "2026-11-16", value: 4, completeness: "complete" });
  assert.deepEqual(desktop.points[16], { from: "2026-11-17", to: "2026-11-17", value: 4, completeness: "partial" });
  assert.deepEqual(desktop.points[17], { from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" });
  const tablet = find(snapshot, "impressions", { project: "acme-site", device: "TABLET" });
  assert.deepEqual(tablet.points[4], { from: "2026-11-05", to: "2026-11-05", value: 0, completeness: "complete" });
  assert.equal(find(snapshot, "clicks", { device: "MOBILE" }).points[0].value, 6);
  const probe = env.apiCalls.find((call) => call.body.dimensions.join(",") === "date" && call.body.dataState === "all");
  assert.equal(probe.body.startDate, "2026-11-09");
  assert.equal(probe.body.endDate, "2026-11-18");
  assert.ok(snapshot.notes.every((note) => !/first incomplete date unavailable/.test(note)));
});

test("monthly points use the API first incomplete date instead of the fixed lag", async () => {
  const env = make(
    { features: new Set(["devices"]) },
    async (call) => {
      if (call.body.dimensions.length === 0) return { rows: [row([], 10, 100, 0.1, 5)] };
      return { rows: [], metadata: { first_incomplete_date: "2026-11-19" } };
    }
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  assert.equal(find(snapshot, "clicks", { project: "acme-site" }).points[0].completeness, "partial");
  const late = make({}, async (call) => (call.body.dimensions.length === 0 ? { rows: [row([], 10, 100)] } : { rows: [], metadata: { first_incomplete_date: "2026-11-10" } }));
  const second = await collectSourceSnapshot(late.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(second.series.length, 4);
  assert.equal(late.apiCalls.length, 1);
  assert.equal(find(second, "clicks", { project: "acme-site" }).points[0].completeness, "complete");
});

test("a failing first incomplete probe falls back to the lag rule with a classed note", async () => {
  const env = make(
    { features: new Set(["devices"]) },
    async (call) => (call.body.dimensions.length === 0 ? { rows: [row([], 10, 100)] } : jsonResponse(500, { error: { message: `secret ${TEST_TOKEN}` } }))
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  assert.equal(find(snapshot, "clicks", { project: "acme-site" }).points[0].completeness, "partial");
  const note = snapshot.notes.find((entry) => /first incomplete date unavailable/.test(entry));
  assert.match(note, /search console error 500 \(searchAnalytics\), using the 3 day lag rule/);
  assert.ok(!JSON.stringify(snapshot).includes(TEST_TOKEN));
});

test("country series keep the top five by impressions and fold the rest into other", async () => {
  const countries = ["bra", "usa", "prt", "arg", "mex", "chl", "col"];
  const env = make(
    { features: new Set(["countries"]) },
    baseApi((call, dims) => {
      assert.equal(dims, "date,country");
      return {
        rows: dailyRows("country", () =>
          countries.map((key, index) => ({ key, clicks: 10 - index, impressions: 1000 - index * 100 }))
        ),
      };
    })
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const listed = snapshot.series.filter((entry) => entry.metric === "clicks" && entry.dimensions.country).map((entry) => entry.dimensions.country);
  assert.deepEqual(listed, ["arg", "bra", "mex", "other", "prt", "usa"]);
  const other = find(snapshot, "impressions", { country: "other" });
  assert.equal(other.points[0].value, 500 + 400);
  assert.equal(find(snapshot, "clicks", { country: "other" }).points[0].value, 5 + 4);
  assert.equal(find(snapshot, "clicks", { country: "bra" }).points[0].value, 10);
});

test("with five or fewer countries there is no other series", async () => {
  const env = make(
    { features: new Set(["countries"]) },
    baseApi(() => ({ rows: dailyRows("country", () => [{ key: "bra", clicks: 1, impressions: 2 }]) }))
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  assert.equal(find(snapshot, "clicks", { country: "other" }), undefined);
});

test("search type series are requested per configured type and flag a missing type as unknown", async () => {
  const env = make(
    { types: ["image", "video"] },
    baseApi((call) => {
      assert.ok(["image", "video"].includes(call.body.type));
      if (call.body.type === "video") return {};
      return { rows: dailyRows(null, () => [{ clicks: 2, impressions: 20, ctr: 0.1, position: 7.5 }]) };
    })
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const image = find(snapshot, "position", { searchType: "image" });
  assert.equal(image.unit, "position");
  assert.equal(image.points[0].value, 7.5);
  assert.equal(find(snapshot, "ctr", { searchType: "image" }).unit, "ratio");
  const video = find(snapshot, "clicks", { searchType: "video" });
  assert.ok(video.points.every((point) => point.value === null && point.completeness === "unknown"));
  const missingDay = find(snapshot, "clicks", { searchType: "image" }).points[17];
  assert.equal(missingDay.value, null);
});

test("brand split uses include and exclude regex filters and derives the unlisted share", async () => {
  const env = make(
    { brandRegexes: new Map([["acme-site", "acme|widgetco"]]) },
    baseApi((call) => {
      const filter = call.body.dimensionFilterGroups?.[0]?.filters?.[0];
      if (!filter) return { rows: dailyRows(null, () => [{ clicks: 10, impressions: 100 }]) };
      assert.equal(filter.dimension, "query");
      assert.equal(filter.expression, "acme|widgetco");
      if (filter.operator === "includingRegex") return { rows: dailyRows(null, () => [{ clicks: 4, impressions: 40 }]) };
      return { rows: dailyRows(null, () => [{ clicks: 3, impressions: 50 }]) };
    })
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  assert.equal(find(snapshot, "clicks", { brand: "branded" }).points[0].value, 4);
  assert.equal(find(snapshot, "impressions", { brand: "nonbranded" }).points[0].value, 50);
  assert.equal(find(snapshot, "clicks", { brand: "unlisted" }).points[0].value, 3);
  assert.equal(find(snapshot, "impressions", { brand: "unlisted" }).points[0].value, 10);
  assert.ok(snapshot.notes.some((note) => /unlisted is the property total minus both/.test(note)));
  assert.ok(!JSON.stringify(snapshot).includes("widgetco"));
});

test("brand unlisted is unknown when the split exceeds the total", async () => {
  const env = make(
    { brandRegexes: new Map([["acme-site", "acme"]]) },
    baseApi((call) => {
      const filter = call.body.dimensionFilterGroups?.[0]?.filters?.[0];
      const clicks = filter ? 8 : 10;
      return { rows: dailyRows(null, () => [{ clicks, impressions: 100 }]) };
    })
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const unlisted = find(snapshot, "clicks", { brand: "unlisted" });
  assert.deepEqual(unlisted.points[0], { from: "2026-11-01", to: "2026-11-01", value: null, completeness: "unknown" });
  assert.ok(snapshot.notes.some((note) => /exceeded the property total/.test(note)));
});

test("a failing brand query keeps the base series and adds a classed note", async () => {
  const env = make(
    { brandRegexes: new Map([["acme-site", "acme"]]) },
    baseApi((call) => (call.body.dimensionFilterGroups ? jsonResponse(403, { error: { message: "nope" } }) : { rows: [] }))
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  assert.equal(snapshot.series.filter((entry) => entry.dimensions.brand).length, 0);
  assert.ok(snapshot.notes.some((note) => /brand query failed, permission denied \(searchAnalytics\)/.test(note)));
  assert.equal(find(snapshot, "clicks", { project: "acme-site" }).points[0].value, 10);
});

const PAGES_NOW = [
  row(["https://www.acme.test/games/zelda?utm=1"], 10, 100, 0.1, 3),
  row(["https://www.acme.test/games/zelda#frag"], 5, 100, 0.05, 5),
  row(["https://www.acme.test/games/mario"], 0, 40, 0, 9),
  row(["https://www.acme.test/"], 20, 200, 0.1, 2),
  row(["https://www.acme.test/about"], 1, 10, 0.1, 8),
];
const PAGES_PREV = [row(["https://www.acme.test/games/zelda"], 8, 80, 0.1, 4), row(["https://www.acme.test/"], 2, 20, 0.1, 2)];

test("page groups aggregate by regex without emitting URLs and compare with the previous window", async () => {
  const groups = [
    { name: "game", matches: glob("/games/*") },
    { name: "home", matches: glob("/") },
  ];
  const env = make(
    { pageGroups: new Map([["acme-site", groups]]) },
    baseApi((call, dims) => {
      assert.equal(dims, "page");
      assert.equal(call.body.dataState, undefined);
      return { rows: call.body.startDate === "2026-11-01" ? PAGES_NOW : PAGES_PREV };
    })
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const game = (metric) => find(snapshot, metric, { pageGroup: "game" });
  assert.deepEqual(game("clicks").points.map((point) => [point.from, point.to, point.value, point.completeness]), [
    ["2026-10-14", "2026-10-31", 8, "complete"],
    ["2026-11-01", "2026-11-18", 15, "partial"],
  ]);
  assert.equal(game("impressions").points[1].value, 240);
  assert.equal(game("pages_with_impressions").points[1].value, 2);
  assert.equal(game("pages_with_clicks").points[1].value, 1);
  assert.equal(game("pages_with_impressions").unit, "pages");
  assert.equal(game("ctr").points[1].value, 15 / 240);
  assert.equal(game("position").points[1].value, (4 * 200 + 9 * 40) / 240);
  assert.equal(find(snapshot, "clicks", { pageGroup: "home" }).points[1].value, 20);
  assert.equal(find(snapshot, "pages_with_impressions", { pageGroup: "other" }).points[1].value, 1);
  const json = JSON.stringify(snapshot);
  assert.ok(!json.includes("zelda") && !json.includes("mario") && !json.includes("utm") && !json.includes("https://www.acme.test/games"));
  assert.ok(snapshot.notes.some((note) => /page group sums come from the page dimension/.test(note)));
});

test("page group points are unknown when a window has no rows or fails, and partial when truncated", async () => {
  const groups = [{ name: "game", matches: glob("/games/**") }];
  const empty = make(
    { pageGroups: new Map([["acme-site", groups]]) },
    baseApi((call) => ({ rows: call.body.startDate === "2026-11-01" ? PAGES_NOW : [] }))
  );
  const first = await collectSourceSnapshot(empty.ctx, PERIOD);
  assert.deepEqual(find(first, "clicks", { pageGroup: "game" }).points[0].completeness, "unknown");
  assert.equal(find(first, "clicks", { pageGroup: "game" }).points[0].value, null);

  const failing = make(
    { pageGroups: new Map([["acme-site", groups]]) },
    baseApi((call) => (call.body.startDate === "2026-11-01" ? jsonResponse(429, { error: { message: "slow" } }) : { rows: PAGES_PREV }))
  );
  const second = await collectSourceSnapshot(failing.ctx, PERIOD);
  assert.equal(find(second, "clicks", { pageGroup: "game" }).points[0].value, 8);
  assert.equal(find(second, "clicks", { pageGroup: "game" }).points[1].completeness, "unknown");
  assert.ok(second.notes.some((note) => /page group query failed, rate limited \(searchAnalytics\)/.test(note)));

  const truncated = make(
    { pageGroups: new Map([["acme-site", groups]]) },
    baseApi((call) => ({
      rows: Array.from({ length: 25000 }, (_, index) => row([`https://www.acme.test/games/g${call.body.startRow + index}`], 1, 2)),
    }))
  );
  const third = await collectSourceSnapshot(truncated.ctx, PERIOD);
  assert.equal(find(third, "clicks", { pageGroup: "game" }).points[0].completeness, "partial");
  assert.ok(third.notes.some((note) => /page group rows hit the cap/.test(note)));
});

function queryRows(kind, current) {
  const entries = {
    query: {
      current: [
        ["q one", 2, 200, 6],
        ["q two", 20, 200, 7],
        ["q three", 5, 100, 8],
        ["q tiny", 0, 10, 5],
        ["q far", 1, 100, 12],
        ["q top", 50, 500, 2],
      ],
      previous: [
        ["q one", 10, 200, 6],
        ["q two", 5, 200, 7],
        ["q three", 5, 100, 8],
        ["q top", 50, 500, 2],
      ],
    },
    page: {
      current: [
        ["https://www.acme.test/a?x=1", 5, 100, 2],
        ["https://www.acme.test/b", 8, 300, 9],
        ["https://www.acme.test/c", 1, 50, 15],
        ["https://www.acme.test/d", 0, 10, 30],
      ],
      previous: [
        ["https://www.acme.test/a", 5, 100, 2],
        ["https://www.acme.test/b", 20, 300, 9],
      ],
    },
  };
  return entries[kind][current ? "current" : "previous"].map(([key, clicks, impressions, position]) => row([key], clicks, impressions, clicks / impressions, position));
}

function opportunityApi(call, dims) {
  assert.ok(dims === "query" || dims === "page");
  return { rows: queryRows(dims, call.body.startDate === "2026-11-09") };
}

test("opportunity and mover series are aggregates over the 7 day windows and never contain text", async () => {
  const env = make({ features: new Set(["opportunities"]) }, baseApi(opportunityApi));
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const point = (metric, dims) => find(snapshot, metric, { project: "acme-site", ...dims }).points[0];
  assert.deepEqual(point("opportunity_queries", {}), { from: "2026-11-09", to: "2026-11-15", value: 1, completeness: "complete" });
  assert.equal(point("opportunity_impressions", { entity: "query" }).value, 200);
  assert.equal(point("opportunity_missed_clicks_estimate", { entity: "query" }).value, 8);
  assert.equal(find(snapshot, "opportunity_missed_clicks_estimate", { entity: "query" }).unit, "clicks");
  assert.equal(point("movers_up", { entity: "query" }).value, 1);
  assert.equal(point("movers_down", { entity: "query" }).value, 1);
  assert.equal(point("suppressed_queries", {}).value, 1);
  assert.equal(point("opportunity_pages", {}).value, 0);
  assert.equal(point("movers_down", { entity: "page" }).value, 1);
  assert.equal(point("movers_up", { entity: "page" }).value, 0);
  assert.equal(point("impressions_by_position_bucket", { positionBucket: "1-3" }).value, 100);
  assert.equal(point("impressions_by_position_bucket", { positionBucket: "4-10" }).value, 300);
  assert.equal(point("impressions_by_position_bucket", { positionBucket: "11-20" }).value, 50);
  assert.equal(point("impressions_by_position_bucket", { positionBucket: "21+" }).value, 10);
  const current = env.apiCalls.filter((call) => call.body.startDate === "2026-11-09" && call.body.dimensions[0] !== "date");
  assert.equal(current.length, 2);
  assert.equal(env.apiCalls.filter((call) => call.body.startDate === "2026-11-02").length, 2);
  const json = JSON.stringify(snapshot);
  for (const text of ["q one", "q two", "q tiny", "acme.test/a", "acme.test/b", "?x=1"]) assert.ok(!json.includes(text), text);
});

test("opportunity windows are partial when they reach the first incomplete date", async () => {
  const env = make(
    { features: new Set(["opportunities"]) },
    async (call) => {
      if (call.body.dimensions.length === 0) return { rows: [row([], 1, 2)] };
      if (call.body.dimensions[0] === "date") return { rows: [], metadata: { first_incomplete_date: "2026-11-12" } };
      return opportunityApi(call, call.body.dimensions[0]);
    }
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  assert.equal(find(snapshot, "opportunity_queries", { project: "acme-site" }).points[0].completeness, "partial");
  assert.equal(find(snapshot, "movers_up", { entity: "page" }).points[0].completeness, "partial");
});

test("opportunity series degrade to unknown when queries fail or return no rows", async () => {
  const failing = make(
    { features: new Set(["opportunities"]) },
    baseApi((call, dims) => (dims === "query" ? jsonResponse(500, { error: { message: "x" } }) : opportunityApi(call, dims)))
  );
  const snapshot = await collectSourceSnapshot(failing.ctx, PERIOD);
  const queries = find(snapshot, "opportunity_queries", { project: "acme-site" });
  assert.equal(queries.points[0].value, null);
  assert.equal(queries.points[0].completeness, "unknown");
  assert.equal(find(snapshot, "suppressed_queries", { project: "acme-site" }).points[0].completeness, "unknown");
  assert.equal(find(snapshot, "movers_up", { entity: "query" }).points[0].value, null);
  assert.equal(find(snapshot, "opportunity_pages", { project: "acme-site" }).points[0].value, 0);
  assert.ok(snapshot.notes.some((note) => /query opportunity query failed, search console error 500/.test(note)));

  const none = make({ features: new Set(["opportunities"]) }, baseApi(() => ({ rows: [] })));
  const empty = await collectSourceSnapshot(none.ctx, PERIOD);
  assert.equal(find(empty, "opportunity_pages", { project: "acme-site" }).points[0].completeness, "unknown");
  assert.equal(find(empty, "impressions_by_position_bucket", { positionBucket: "1-3" }).points[0].value, null);
});

test("opportunity rows with missing values make the aggregate unknown", async () => {
  const env = make(
    { features: new Set(["opportunities"]) },
    baseApi((call, dims) => {
      if (dims === "page") return { rows: [{ keys: ["https://www.acme.test/a"], clicks: null, impressions: 100, ctr: null, position: 5 }] };
      return opportunityApi(call, dims);
    })
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const pages = find(snapshot, "opportunity_pages", { project: "acme-site" }).points[0];
  assert.deepEqual([pages.value, pages.completeness], [null, "unknown"]);
  assert.equal(find(snapshot, "movers_up", { entity: "page" }).points[0].value, null);
  assert.equal(find(snapshot, "impressions_by_position_bucket", { positionBucket: "4-10" }).points[0].value, 100);
  assert.equal(find(snapshot, "opportunity_queries", { project: "acme-site" }).points[0].value, 1);
});

test("the enrichment window is skipped for a period that starts in the future", async () => {
  const env = make({ features: new Set(["devices", "sitemaps"]) }, baseApi(() => ({ rows: [] })));
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-12-01", to: "2026-12-31" });
  assert.ok(snapshot.notes.some((note) => /period starts in the future/.test(note)));
  assert.equal(snapshot.series.filter((entry) => entry.dimensions.device).length, 0);
});

test("a failing site gets no enrichment calls and series stay sorted deterministically", async () => {
  const env = createEnv({
    sites: [ACME],
    extraConfig: { features: new Set(["devices", "countries", "opportunities", "sitemaps"]) },
    api: async () => jsonResponse(403, { error: { message: "denied" } }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  assert.equal(env.apiCalls.length, 1);
  assert.equal(snapshot.series.length, 4);
});

test("all features together keep the base series and stay revision stable", async () => {
  const groups = [{ name: "game", matches: glob("/games/**") }];
  const config = {
    features: new Set(["devices", "countries", "opportunities", "sitemaps"]),
    types: ["image"],
    brandRegexes: new Map([["acme-site", "acme"]]),
    pageGroups: new Map([["acme-site", groups]]),
  };
  const api = baseApi((call, dims) => {
    if (call.method === "GET") return { sitemap: [] };
    if (dims === "page" || dims === "query") return { rows: dims === "page" ? PAGES_NOW : queryRows("query", true) };
    return { rows: dailyRows(dims === "date" ? null : dims.split(",")[1], () => [{ key: "X", clicks: 1, impressions: 2 }]) };
  });
  const env = make(config, api);
  const first = await collectSourceSnapshot(env.ctx, PERIOD);
  const base = first.series.filter((entry) => Object.keys(entry.dimensions).length === 1 && ["clicks", "impressions", "ctr", "position"].includes(entry.metric));
  assert.deepEqual(base.map((entry) => entry.metric), ["clicks", "ctr", "impressions", "position"]);
  const second = await collectSourceSnapshot(make(config, api).ctx, PERIOD);
  assert.equal(first.revision, second.revision);
  assert.ok(first.notes.some((note) => /no sitemaps are submitted/.test(note)));
});

test("pure helpers: windows, buckets, grouping and aggregation", () => {
  assert.equal(enrichWindows(new Date("2026-12-01T00:00:00Z"), new Date("2026-12-31T00:00:00Z"), new Date("2026-11-18T12:00:00Z")), null);
  const wide = enrichWindows(new Date("2026-01-01T00:00:00Z"), new Date("2026-11-30T00:00:00Z"), new Date("2026-11-18T12:00:00Z"));
  assert.deepEqual(wide.current, { from: "2026-10-22", to: "2026-11-18" });
  assert.deepEqual(wide.previous, { from: "2026-09-24", to: "2026-10-21" });
  assert.equal(wide.days.length, 28);
  assert.deepEqual(wide.moverCurrent, { from: "2026-11-09", to: "2026-11-15" });
  assert.deepEqual(wide.moverPrevious, { from: "2026-11-02", to: "2026-11-08" });
  const historic = enrichWindows(new Date("2026-08-01T00:00:00Z"), new Date("2026-08-31T00:00:00Z"), new Date("2026-11-18T12:00:00Z"));
  assert.deepEqual(historic.moverCurrent, { from: "2026-08-25", to: "2026-08-31" });
  assert.deepEqual([positionBucket(0.4), positionBucket(3.4), positionBucket(10.4), positionBucket(20.4), positionBucket(20.6)], ["1-3", "1-3", "4-10", "11-20", "21+"]);
  assert.equal(positionBucket(7), "4-10");
  assert.equal(positionBucket(15), "11-20");
  const groups = [{ name: "game", matches: glob("/games/**") }];
  assert.equal(assignGroup("https://www.acme.test/games/x?y=1", groups), "game");
  assert.equal(assignGroup("https://www.acme.test/blog", groups), "other");
  const pages = aggregatePages([row(["https://www.acme.test/games/x?a=1"], 1, 10, 0.1, 2), row(["https://www.acme.test/games/x#b"], 3, 30, 0.1, 4), row([""], 1, 1)]);
  assert.equal(pages.entities.size, 1);
  assert.equal(pages.entities.get("https://www.acme.test/games/x").position, (2 * 10 + 4 * 30) / 40);
  const zero = aggregateQueries([row(["q"], 0, 0, 0, 0)]);
  assert.equal(zero.entities.get("q").position, null);
  const summary = summarizeGroups(zero.entities, groups);
  assert.equal(summary.find((entry) => entry.name === "other").ctr, null);
  assert.equal(summarizePositionBuckets(zero.entities).get("1-3"), 0);
  assert.deepEqual(summarizeOpportunities(new Map(), 50), { count: 0, impressions: 0, missedClicks: 0 });
  assert.deepEqual(summarizeMovers(new Map(), new Map(), { minImpressions: 1, minClicks: 1 }), { up: 0, down: 0 });
});

test("unlisted_share is the unlisted impressions over the property total and unknown without totals", async () => {
  const env = make(
    { brandRegexes: new Map([["acme-site", "acme"]]) },
    baseApi((call) => {
      const filter = call.body.dimensionFilterGroups?.[0]?.filters?.[0];
      if (!filter) return { rows: dailyRows(null, (day) => (day === "2026-11-02" ? [{ clicks: 0, impressions: 0 }] : [{ clicks: 10, impressions: 100 }])) };
      const impressions = filter.operator === "includingRegex" ? 40 : 50;
      return { rows: dailyRows(null, () => [{ clicks: 1, impressions }]) };
    })
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const share = find(snapshot, "unlisted_share", { project: "acme-site" });
  assert.equal(share.unit, "ratio");
  assert.deepEqual(Object.keys(share.dimensions), ["project"]);
  assert.deepEqual(share.points[0], { from: "2026-11-01", to: "2026-11-01", value: 0.1, completeness: "complete" });
  assert.deepEqual(share.points[1], { from: "2026-11-02", to: "2026-11-02", value: null, completeness: "unknown" });
  assert.deepEqual(share.points[17], { from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" });
  assert.equal(share.points[16].completeness, "partial");
  assert.ok(share.points.every((point) => point.value === null || (point.value >= 0 && point.value <= 1)));
  assert.equal(find(snapshot, "impressions", { brand: "unlisted" }).points[0].value, 10);
});

test("truncated daily results never turn missing days into zeros", async () => {
  const env = make(
    { features: new Set(["devices"]) },
    baseApi(() => ({ rows: Array.from({ length: 25000 }, () => row(["2026-11-01", "DESKTOP"], 1, 2)) }))
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const desktop = find(snapshot, "clicks", { device: "DESKTOP" });
  assert.equal(desktop.points[0].completeness, "partial");
  assert.deepEqual(desktop.points[3], { from: "2026-11-04", to: "2026-11-04", value: null, completeness: "unknown" });
  assert.ok(desktop.points.slice(1).every((point) => point.value === null));
  assert.ok(snapshot.notes.some((note) => /device rows hit the cap/.test(note)));
});

test("the previous page group window is partial when it overlaps the partial threshold", async () => {
  const groups = [{ name: "game", matches: glob("/games/**") }];
  const env = make(
    { pageGroups: new Map([["acme-site", groups]]) },
    async (call) => {
      if (call.body.dimensions.length === 0) return { rows: [row([], 1, 2)] };
      if (call.body.rowLimit === 12) return { rows: [], metadata: { first_incomplete_date: "2026-10-20" } };
      return { rows: call.body.startDate === "2026-11-01" ? PAGES_NOW : PAGES_PREV };
    }
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const points = find(snapshot, "clicks", { pageGroup: "game" }).points;
  assert.deepEqual(points.map((point) => point.completeness), ["partial", "partial"]);
  const early = make(
    { pageGroups: new Map([["acme-site", groups]]) },
    async (call) => {
      if (call.body.dimensions.length === 0) return { rows: [row([], 1, 2)] };
      if (call.body.rowLimit === 12) return { rows: [], metadata: { first_incomplete_date: "2026-11-10" } };
      return { rows: call.body.startDate === "2026-11-01" ? PAGES_NOW : PAGES_PREV };
    }
  );
  const second = await collectSourceSnapshot(early.ctx, PERIOD);
  assert.deepEqual(find(second, "clicks", { pageGroup: "game" }).points.map((point) => point.completeness), ["complete", "partial"]);
});

test("missing fields make brand, group, bucket and mover aggregates unknown instead of zero", async () => {
  const groups = [{ name: "game", matches: glob("/games/**") }];
  const gap = (keys, fields) => ({ keys, clicks: 1, impressions: 100, ctr: 0.1, position: 5, ...fields });
  const env = make(
    { brandRegexes: new Map([["acme-site", "acme"]]), pageGroups: new Map([["acme-site", groups]]), features: new Set(["opportunities"]) },
    baseApi((call, dims) => {
      const filter = call.body.dimensionFilterGroups?.[0]?.filters?.[0];
      if (dims === "date") {
        const clicks = filter?.operator === "includingRegex" ? null : 10;
        return { rows: dailyRows(null, () => [{ clicks, impressions: 100 }]) };
      }
      if (dims === "page") {
        return { rows: [gap(["https://www.acme.test/games/a"], { clicks: null }), gap(["https://www.acme.test/games/b"], { position: null }), gap(["https://www.acme.test/c"], {})] };
      }
      return { rows: [gap(["q1"], { impressions: null }), gap(["q2"], {})] };
    })
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  assert.equal(find(snapshot, "clicks", { brand: "branded" }).points[0].value, null);
  assert.equal(find(snapshot, "clicks", { brand: "unlisted" }).points[0].value, null);
  assert.equal(find(snapshot, "impressions", { brand: "unlisted" }).points[0].value, null);
  const game = (metric) => find(snapshot, metric, { pageGroup: "game" }).points[1];
  assert.equal(game("clicks").value, null);
  assert.equal(game("impressions").value, 200);
  assert.equal(game("ctr").value, null);
  assert.equal(game("position").value, null);
  assert.equal(game("pages_with_clicks").value, null);
  assert.equal(game("pages_with_impressions").value, 2);
  assert.equal(find(snapshot, "clicks", { pageGroup: "other" }).points[1].value, 1);
  assert.equal(find(snapshot, "impressions_by_position_bucket", { positionBucket: "4-10" }).points[0].value, null);
  assert.equal(find(snapshot, "movers_up", { entity: "query" }).points[0].value, null);
  assert.equal(find(snapshot, "opportunity_queries", { project: "acme-site" }).points[0].value, null);
  const suppressed = find(snapshot, "suppressed_queries", { project: "acme-site" }).points[0];
  assert.deepEqual([suppressed.value, suppressed.completeness], [null, "unknown"]);
});

test("unreadable metric values make the row and its aggregates unknown", async () => {
  const bad = (fields) => ({ keys: [], clicks: 1, impressions: 2, ctr: 0.5, position: 3, ...fields });
  for (const fields of [{ clicks: "7" }, { impressions: -1 }, { ctr: 1.5 }, { position: 0 }, { clicks: Infinity }]) {
    const env = make({}, async () => ({ rows: [bad(fields)] }));
    const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
    const unknown = snapshot.series.filter((entry) => entry.points[0].value === null && entry.points[0].completeness === "unknown");
    assert.equal(unknown.length, 1, JSON.stringify(fields));
  }
});

test("the glob matcher agrees with a reference implementation and stays linear in the path", () => {
  const reference = (pattern, segments) => {
    if (pattern.length === 0) return segments.length === 0;
    if (pattern[0] === "**") return reference(pattern.slice(1), segments) || (segments.length > 0 && reference(pattern, segments.slice(1)));
    if (segments.length === 0) return false;
    const regex = new RegExp("^" + pattern[0].split("*").map((part) => part.replace(/[.]/g, "\.")).join("[^/]*") + "$");
    return regex.test(segments[0]) && reference(pattern.slice(1), segments.slice(1));
  };
  const parts = ["a", "b", "ab", "*", "a*", "*b", "**"];
  let seed = 7;
  const next = (limit) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % limit;
  };
  for (let round = 0; round < 3000; round++) {
    const pattern = Array.from({ length: next(5) }, () => parts[next(parts.length)]);
    const segments = Array.from({ length: next(6) }, () => ["a", "b", "ab", "aab", "ba"][next(5)]);
    assert.equal(matchSegments(pattern, segments), reference(pattern, segments), JSON.stringify([pattern, segments]));
  }
  const segments = Array.from({ length: 100000 }, (_, index) => (index % 2 ? "a" : "b"));
  const started = process.hrtime.bigint();
  assert.equal(matchSegments(["**", "a", "**", "a", "**", "a", "**", "c"], segments), false);
  assert.equal(matchSegments(["**", "b", "**", "a", "**", "a"], segments), true);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000);
});

test("non finite sums become unknown", async () => {
  const groups = [{ name: "game", matches: glob("/games/**") }];
  const env = make(
    { pageGroups: new Map([["acme-site", groups]]) },
    baseApi(() => ({ rows: [row(["https://www.acme.test/games/a"], 1e308, 1e308), row(["https://www.acme.test/games/b"], 1e308, 1e308)] }))
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  const game = (metric) => find(snapshot, metric, { pageGroup: "game" }).points[1];
  for (const metric of ["clicks", "impressions", "ctr", "position"]) {
    assert.deepEqual([game(metric).value, game(metric).completeness], [null, "unknown"], metric);
  }
  assert.equal(game("pages_with_impressions").value, 2);
});

test("device and country sums with a missing field stay unknown", async () => {
  const env = make(
    { features: new Set(["devices", "countries"]) },
    baseApi((call, dims) => {
      if (dims === "date,device") return { rows: [row(["2026-11-01", "DESKTOP"], null, 10), row(["2026-11-01", "bad"], 1, 10), row(["2026-11-01", "worse"], 1, 10)] };
      const countries = ["bra", "usa", "prt", "arg", "mex", "chl"];
      return { rows: [...countries.map((c, i) => row(["2026-11-01", c], 5, 100 - i)), row(["2026-11-01", "col"], null, 1), row(["2026-11-01", "ven"], 2, 1)] };
    })
  );
  const snapshot = await collectSourceSnapshot(env.ctx, PERIOD);
  assert.equal(find(snapshot, "clicks", { device: "DESKTOP" }).points[0].value, null);
  assert.equal(find(snapshot, "clicks", { device: "other" }).points[0].value, 2);
  assert.equal(find(snapshot, "impressions", { device: "other" }).points[0].value, 20);
  assert.equal(find(snapshot, "clicks", { country: "other" }).points[0].value, null);
  assert.equal(find(snapshot, "impressions", { country: "other" }).points[0].value, 97);
});

test("sitemap and inspection series only describe a period that includes today", async () => {
  const urls = ["https://www.acme.test/a"];
  const env = make(
    { features: new Set(["sitemaps"]), inspectUrls: new Map([[ACME.siteUrl, urls]]) },
    async (call) => {
      if (call.method === "GET") return { sitemap: [] };
      if (call.url.includes("urlInspection")) return { inspectionResult: { indexStatusResult: { verdict: "PASS" } } };
      return { rows: [row([], 1, 2)] };
    }
  );
  const historic = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(env.apiCalls.filter((call) => call.method === "GET" || call.url.includes("urlInspection")).length, 0);
  const inspected = find(historic, "inspected_urls", { project: "acme-site" });
  assert.deepEqual(inspected.points[0], { from: "2026-10-31", to: "2026-10-31", value: null, completeness: "unknown" });
  assert.equal(historic.series.filter((entry) => entry.metric === "not_indexed_urls").length, 5);
  assert.ok(historic.series.every((entry) => !entry.metric.startsWith("sitemap_")));
  assert.ok(historic.notes.some((note) => /period does not include it/.test(note)));
  const current = await collectSourceSnapshot(env.ctx, { from: "2026-11-01", to: "2026-11-18" });
  assert.equal(find(current, "inspected_urls", { project: "acme-site" }).points[0].value, 1);
  const future = await collectSourceSnapshot(env.ctx, { from: "2026-12-01", to: "2026-12-31" });
  assert.equal(find(future, "inspected_urls", { project: "acme-site" }).points[0].value, null);
});
