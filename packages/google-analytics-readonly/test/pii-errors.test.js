import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_LABEL_LENGTH, REDACTED_LABEL, sanitizeLabel, sanitizeLandingPage } from "../src/breakdowns.js";
import { runReport } from "../src/ga4.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { registerTools } from "../src/tools.js";
import { createEnv, jsonResponse, makeFakeServer, reportRows, TEST_KEYS } from "./helpers.js";

const ONE = [{ id: "111111111", project: "acme-site" }];
const RANGE = { from: "2026-09-01", to: "2026-11-18" };
const EMAIL_TEXT = "free text for jane.doe@example.com in project 4242";
const BASE_ROWS = [
  [["202609"], [100, 200, 50, 5, 150, 400, 0.5, 90]],
  [["202610"], [110, 210, 55, 6, 160, 420, 0.6, 95]],
  [["202611"], [30, 60, 10, 1, 40, 100, 0.4, 80]],
];

function find(snapshot, metric, dimensions) {
  return snapshot.series.find((series) => series.metric === metric && JSON.stringify(series.dimensions) === JSON.stringify(dimensions));
}

function values(series) {
  return series.points.map((point) => point.value);
}

function api({ metadata, byDimension = {}, admin, base } = {}) {
  return async (call) => {
    if (call.url.includes("analyticsadmin")) return admin ? admin() : { keyEvents: [] };
    const names = call.body.dimensions.map((dimension) => dimension.name);
    if (names.length === 1) return base ? base(call) : reportRows(BASE_ROWS);
    return { ...byDimension[names[1]](call), ...(metadata ? { metadata } : {}) };
  };
}

test("sanitizeLabel strips query strings and fragments and redacts ids, emails and equals signs", () => {
  assert.equal(sanitizeLabel("google / organic"), "google / organic");
  assert.equal(sanitizeLabel("(not set)"), "(not set)");
  assert.equal(sanitizeLabel(""), "(not set)");
  assert.equal(sanitizeLabel(undefined), "(not set)");
  assert.equal(sanitizeLabel("newsletter?uid=42&e=a@b.co / email"), "newsletter / email");
  assert.equal(sanitizeLabel("site.com#section / referral"), "site.com / referral");
  assert.equal(sanitizeLabel("john.doe@example.com / email"), REDACTED_LABEL);
  assert.equal(sanitizeLabel("utm=abc / cpc"), REDACTED_LABEL);
  assert.equal(sanitizeLabel("ref 1234567 / x"), REDACTED_LABEL);
  assert.equal(sanitizeLabel("ref 12345 / x"), "ref 12345 / x");
  assert.equal(sanitizeLabel("9f8b7c6d-1234-4abc-8def-0123456789ab / x"), REDACTED_LABEL);
  assert.equal(sanitizeLabel("0123456789abcdef / x"), REDACTED_LABEL);
  assert.equal(sanitizeLabel("jane%40example.com / x"), REDACTED_LABEL);
  assert.equal(sanitizeLabel("a".repeat(40)), REDACTED_LABEL);
  assert.equal(sanitizeLabel("word ".repeat(30).trim()).length, MAX_LABEL_LENGTH);
  assert.equal(sanitizeLandingPage("/" + "x".repeat(200)), "/:id");
});

test("snapshot dimension values never carry emails, query strings or ids", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { snapshotDimensions: ["source_medium", "first_user_channel", "country"] },
    api: api({
      byDimension: {
        sessionSourceMedium: () =>
          reportRows([
            [["202610", "google / organic"], [100]],
            [["202610", "john.doe@example.com / email"], [7]],
            [["202610", "newsletter?uid=42&e=a@b.co / email"], [5]],
            [["202610", "another=thing / x"], [3]],
          ]),
        firstUserDefaultChannelGroup: () => reportRows([[["202610", "user@example.com"], [1]]]),
        country: () => reportRows([[["202610", "Brazil"], [1]]]),
      },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.deepEqual(values(find(snapshot, "sessions", { project: "acme-site", source_medium: "google / organic" })), [null, 100, null]);
  assert.deepEqual(values(find(snapshot, "sessions", { project: "acme-site", source_medium: "newsletter / email" })), [null, 5, null]);
  assert.deepEqual(values(find(snapshot, "sessions", { project: "acme-site", source_medium: REDACTED_LABEL })), [null, 10, null]);
  assert.ok(find(snapshot, "newUsers", { project: "acme-site", first_user_channel: REDACTED_LABEL }));
  const text = JSON.stringify(snapshot);
  assert.ok(!/example\.com|@|uid=|another=/.test(text));
});

test("event names that look like ids are dropped from key events and funnel series", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { keyEventsTop: 5, funnelEvents: { "*": ["view"] } },
    api: api({
      byDimension: {
        eventName: (call) =>
          call.body.dimensionFilter.filter.fieldName === "isKeyEvent"
            ? reportRows([[["202610", "sign_up"], [3]], [["202610", "evt_123456789012"], [9]]])
            : reportRows([[["202610", "view"], [3]], [["202610", "evt_123456789012"], [9]]]),
      },
    }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.ok(!JSON.stringify(snapshot.series).includes("evt_123456789012"));
  assert.ok(find(snapshot, "keyEvents", { project: "acme-site", event: "sign_up" }));
  assert.ok(snapshot.notes.includes("acme-site (111111111): 1 event rows skipped (unsupported event name format)"));
});

test("run_report sanitizes free text dimension values in its output", async () => {
  const env = createEnv({
    api: async () =>
      reportRows([
        [["john@example.com / email", "sign_up", "/u/jane@x.com?x=1", "/p/1234567/edit?token=1"], [1]],
        [["google / organic", "evt_123456789012", "/blog/post", "/"], [2]],
      ]),
  });
  const result = await runReport(env.ctx, {
    property: "acme-site",
    from: "2026-11-01",
    to: "2026-11-02",
    metrics: ["sessions"],
    dimensions: ["sessionSourceMedium", "eventName", "landingPage", "pagePath"],
  });
  assert.deepEqual(result.rows, [
    { sessionSourceMedium: REDACTED_LABEL, eventName: "sign_up", landingPage: "/u/:id", pagePath: "/p/:id/edit", sessions: 1 },
    { sessionSourceMedium: "google / organic", eventName: REDACTED_LABEL, landingPage: "/blog/post", pagePath: "/", sessions: 2 },
  ]);
  const plain = await runReport(
    createEnv({ api: async () => reportRows([[["Brazil", "mobile"], [4]]]) }).ctx,
    { property: "acme-site", from: "2026-11-01", to: "2026-11-02", metrics: ["sessions"], dimensions: ["country", "deviceCategory"] }
  );
  assert.deepEqual(plain.rows, [{ country: "Brazil", deviceCategory: "mobile", sessions: 4 }]);
});

const REGISTERED = { keyEvents: [{ eventName: "sign_up", createTime: "2026-01-01T00:00:00Z" }] };

function gapApi(metadata) {
  return api({
    metadata,
    admin: () => REGISTERED,
    byDimension: {
      eventName: (call) =>
        call.body.dimensionFilter.filter.fieldName === "isKeyEvent"
          ? reportRows([[["202610", "sign_up"], [7]]])
          : reportRows([[["202609", "view"], [10]], [["202610", "view"], [8]]]),
    },
  });
}

test("a thresholded or sampled report never turns a missing row into zero", async () => {
  for (const metadata of [{ subjectToThresholding: true }, { samplingMetadatas: [{}] }]) {
    const env = createEnv({ properties: ONE, extraConfig: { keyEventsTop: 2, funnelEvents: { "*": ["view"] } }, api: gapApi(metadata) });
    const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
    const signUp = find(snapshot, "keyEvents", { project: "acme-site", event: "sign_up" });
    assert.deepEqual(values(signUp), [null, 7, null]);
    assert.deepEqual(signUp.points.map((point) => point.completeness), ["unknown", "partial", "unknown"]);
    const view = find(snapshot, "activeUsers", { project: "acme-site", step: "view", step_index: "1" });
    assert.deepEqual(values(view), [10, 8, null]);
  }
});

test("without thresholding or sampling the same gaps are zero for registered events and funnel steps already seen", async () => {
  const env = createEnv({ properties: ONE, extraConfig: { keyEventsTop: 2, funnelEvents: { "*": ["view"] } }, api: gapApi(undefined) });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  assert.deepEqual(values(find(snapshot, "keyEvents", { project: "acme-site", event: "sign_up" })), [0, 7, 0]);
  assert.deepEqual(values(find(snapshot, "activeUsers", { project: "acme-site", step: "view", step_index: "1" })), [10, 8, 0]);
});

test("funnel steps are unknown before the first period where the event has rows", async () => {
  const env = createEnv({
    properties: ONE,
    extraConfig: { funnelEvents: { "*": ["late_step"] } },
    api: api({ byDimension: { eventName: () => reportRows([[["202611", "late_step"], [4]]]) } }),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, RANGE);
  const series = find(snapshot, "activeUsers", { project: "acme-site", step: "late_step", step_index: "1" });
  assert.deepEqual(values(series), [null, null, 4]);
  assert.deepEqual(series.points.map((point) => point.completeness), ["unknown", "unknown", "partial"]);
});

test("API error text with an email never reaches notes, problems or details", async () => {
  const failing = (status, code = "INVALID_ARGUMENT") => jsonResponse(status, { error: { status: code, message: EMAIL_TEXT } });
  const base = createEnv({ properties: ONE, api: async () => failing(400) });
  const snapshot = await collectSourceSnapshot(base.ctx, RANGE);
  assert.ok(snapshot.notes.includes("acme-site (111111111): report failed (bad request (runReport))"));

  const channel = createEnv({
    properties: ONE,
    snapshotChannels: true,
    api: async (call) => (call.body.dimensions.length === 1 ? reportRows(BASE_ROWS) : failing(429, "RESOURCE_EXHAUSTED")),
  });
  const channelSnapshot = await collectSourceSnapshot(channel.ctx, RANGE);
  assert.ok(channelSnapshot.notes.includes("acme-site (111111111): channels breakdown failed (quota exceeded)"));

  const health = await collectSourceHealth(createEnv({ properties: ONE, api: async () => failing(404, "NOT_FOUND") }).ctx);
  assert.equal(health.details["acme-site.error"], "not found (runReport)");
  assert.equal(health.details["acme-site.errorStatus"], 404);
  assert.equal(health.problems[0], "acme-site (111111111): report failed (not found (runReport))");

  const serverError = await collectSourceHealth(createEnv({ properties: ONE, api: async () => failing(503, "UNAVAILABLE") }).ctx);
  assert.equal(serverError.details["acme-site.error"], "google error 503");

  for (const document of [snapshot, channelSnapshot, health, serverError]) {
    const text = JSON.stringify(document);
    assert.ok(!text.includes("jane.doe@example.com") && !text.includes("4242") && !text.includes("free text"));
  }
});

test("token exchange failures in health report only the status and the error code", async () => {
  const env = createEnv({
    token: async () => jsonResponse(400, { error: "invalid_grant", error_description: `Invalid JWT for jane.doe@example.com ${TEST_KEYS.privateKey}` }),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.deepEqual(health.problems, ["token exchange failed (HTTP 400, invalid_grant)"]);
  assert.ok(!JSON.stringify(health).includes("jane.doe"));

  const odd = createEnv({ token: async () => jsonResponse(500, { error: "Weird Code With Spaces jane@example.com" }) });
  assert.deepEqual((await collectSourceHealth(odd.ctx)).problems, ["token exchange failed (HTTP 500)"]);

  const unreachable = createEnv({ token: async () => Promise.reject(new Error("socket hang up")) });
  assert.deepEqual((await collectSourceHealth(unreachable.ctx)).problems, ["token exchange failed (network error)"]);
});

test("run_report API failures return an error class instead of the API text", async () => {
  const env = createEnv({ api: async () => jsonResponse(400, { error: { status: "INVALID_ARGUMENT", message: EMAIL_TEXT } }) });
  const server = makeFakeServer();
  registerTools(server, env.ctx);
  const result = await server.call("run_report", { property: "acme-site", from: "2026-11-01", to: "2026-11-02", metrics: ["sessions"] });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "Error: Google Analytics request failed: bad request (request)");
  const invalid = await server.call("run_report", { property: "acme-site", from: "nope", to: "2026-11-02", metrics: ["sessions"] });
  assert.match(invalid.content[0].text, /from must be an ISO date/);
});
