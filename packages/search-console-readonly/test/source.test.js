import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot, MAX_SNAPSHOT_MONTHS } from "../src/source.js";
import { createEnv, jsonResponse, searchRows, TEST_KEYS, TEST_TOKEN } from "./helpers.js";

const ACME = "https://www.acme.test/";
const GLOBEX = "sc-domain:globex.test";

function monthlyApi(call) {
  const factor = call.url.includes("globex") ? 2 : 1;
  const month = call.body.startDate.slice(0, 7);
  const table = {
    "2026-09": [100, 1000, 0.1, 8.5],
    "2026-10": [120, 1200, 0.1, 8.1],
    "2026-11": [30, 400, 0.075, 7.9],
  };
  const values = table[month];
  if (!values) return {};
  return searchRows([[[], values[0] * factor, values[1] * factor, values[2], values[3]]]);
}

function pick(snapshot, metric, project) {
  return snapshot.series.find((series) => series.metric === metric && series.dimensions.project === project);
}

test("source_snapshot returns the contract v1 shape with monthly series per site", async () => {
  const env = createEnv({ api: async (call) => monthlyApi(call) });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-11-18" });
  assert.deepEqual(Object.keys(snapshot).sort(), ["contractVersion", "generatedAt", "notes", "period", "rawRef", "revision", "series"]);
  assert.equal(snapshot.contractVersion, 1);
  assert.equal(snapshot.generatedAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual(snapshot.period, { from: "2026-09-01T00:00:00.000Z", to: "2026-11-18T23:59:59.000Z" });
  assert.equal(snapshot.rawRef, null);
  assert.match(snapshot.revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    snapshot.series.map((series) => `${series.dimensions.project}:${series.metric}`),
    [
      "acme-site:clicks",
      "acme-site:ctr",
      "acme-site:impressions",
      "acme-site:position",
      "globex-app:clicks",
      "globex-app:ctr",
      "globex-app:impressions",
      "globex-app:position",
    ]
  );
  const clicks = pick(snapshot, "clicks", "acme-site");
  assert.equal(clicks.unit, "clicks");
  assert.deepEqual(clicks.dimensions, { project: "acme-site" });
  assert.deepEqual(clicks.points, [
    { from: "2026-09-01", to: "2026-09-30", value: 100, completeness: "complete" },
    { from: "2026-10-01", to: "2026-10-31", value: 120, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 30, completeness: "partial" },
  ]);
  assert.equal(pick(snapshot, "impressions", "globex-app").points[1].value, 2400);
  assert.equal(pick(snapshot, "ctr", "acme-site").unit, "ratio");
  assert.equal(pick(snapshot, "ctr", "acme-site").points[2].value, 0.075);
  assert.equal(pick(snapshot, "position", "acme-site").unit, "position");
  assert.equal(pick(snapshot, "position", "acme-site").points[0].value, 8.5);
  assert.equal(env.apiCalls.length, 6);
  assert.deepEqual(env.apiCalls[0].body, {
    startDate: "2026-09-01",
    endDate: "2026-09-30",
    dimensions: [],
    rowLimit: 1,
    startRow: 0,
  });
  assert.ok(snapshot.notes.some((note) => /lags about 3 days/.test(note)));
});

test("source_snapshot has no lag note when the period ends before the lag window", async () => {
  const env = createEnv({ sites: [{ siteUrl: ACME, project: "acme-site" }], api: async (call) => monthlyApi(call) });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-10-31" });
  assert.deepEqual(snapshot.notes, []);
});

test("the revision is stable for the same data and changes with the data", async () => {
  const env = createEnv({ api: async (call) => monthlyApi(call) });
  const first = await collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-11-18" });
  env.clock.time = new Date("2026-11-18T20:00:00Z");
  const second = await collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-11-18" });
  assert.equal(first.revision, second.revision);
  const changed = createEnv({
    api: async (call) => {
      const data = monthlyApi(call);
      if (data.rows) data.rows[0].clicks += 1;
      return data;
    },
  });
  const third = await collectSourceSnapshot(changed.ctx, { from: "2026-09-01", to: "2026-11-18" });
  assert.notEqual(first.revision, third.revision);
});

test("months without rows are null with unknown completeness, never zero", async () => {
  const env = createEnv({ sites: [{ siteUrl: ACME, project: "acme-site" }], api: async (call) => monthlyApi(call) });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-08-01", to: "2026-10-31" });
  const points = pick(snapshot, "clicks", "acme-site").points;
  assert.deepEqual(points.map((point) => [point.value, point.completeness]), [
    [null, "unknown"],
    [100, "complete"],
    [120, "complete"],
  ]);
});

test("a site with no rows at all adds a note and keeps null series", async () => {
  const env = createEnv({ sites: [{ siteUrl: ACME, project: "acme-site" }], api: async () => ({}) });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(snapshot.series.length, 4);
  assert.ok(snapshot.notes.some((note) => /acme-site \(https:\/\/www\.acme\.test\/\): no rows returned/.test(note)));
  assert.ok(snapshot.series.every((series) => series.points.every((point) => point.value === null)));
});

test("the month containing the last three days is partial and older months complete", async () => {
  const env = createEnv({
    sites: [{ siteUrl: ACME, project: "acme-site" }],
    start: "2026-11-02T08:00:00Z",
    api: async (call) => monthlyApi(call),
  });
  const early = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(pick(early, "clicks", "acme-site").points[0].completeness, "partial");
  env.clock.time = new Date("2026-11-04T08:00:00Z");
  const later = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(pick(later, "clicks", "acme-site").points[0].completeness, "complete");
});

test("a clipped first month is partial", async () => {
  const env = createEnv({ sites: [{ siteUrl: ACME, project: "acme-site" }], api: async (call) => monthlyApi(call) });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-15", to: "2026-10-31" });
  const point = pick(snapshot, "clicks", "acme-site").points[0];
  assert.equal(point.from, "2026-10-15");
  assert.equal(point.completeness, "partial");
});

test("a failing site stops after the first error, gets null series and a redacted note", async () => {
  const env = createEnv({
    api: async (call) =>
      call.url.includes("globex")
        ? jsonResponse(403, { error: { status: "PERMISSION_DENIED", message: `denied Bearer ${TEST_TOKEN}` } })
        : monthlyApi(call),
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-09-01", to: "2026-11-18" });
  assert.equal(snapshot.series.length, 8);
  assert.equal(pick(snapshot, "clicks", "acme-site").points[0].value, 100);
  assert.ok(pick(snapshot, "clicks", "globex-app").points.every((point) => point.value === null && point.completeness === "unknown"));
  const note = snapshot.notes.find((entry) => entry.startsWith("globex-app"));
  assert.match(note, /query for 2026-09 failed \(403\)/);
  assert.ok(!note.includes(TEST_TOKEN));
  assert.equal(snapshot.notes.filter((entry) => entry.startsWith("globex-app")).length, 1);
  assert.equal(env.apiCalls.filter((call) => call.url.includes("globex")).length, 1);
});

test("a failure without a status code is described without one", async () => {
  const env = createEnv({
    sites: [{ siteUrl: ACME, project: "acme-site" }],
    api: async () => {
      throw new Error("kaput");
    },
  });
  const snapshot = await collectSourceSnapshot(env.ctx, { from: "2026-10-01", to: "2026-10-31" });
  assert.match(snapshot.notes[0], /query for 2026-10 failed \(no status\): network error \(searchAnalytics\)$/);
});

test("snapshot rejects bad ranges and oversized spans before any API call", async () => {
  const env = createEnv();
  await assert.rejects(collectSourceSnapshot(env.ctx, { from: "2026-11-02", to: "2026-11-01" }), /before from/);
  await assert.rejects(collectSourceSnapshot(env.ctx, { from: "x", to: "2026-11-01" }), /from must be an ISO date/);
  await assert.rejects(
    collectSourceSnapshot(env.ctx, { from: "2024-01-01", to: "2026-11-01" }),
    new RegExp(`maximum is ${MAX_SNAPSHOT_MONTHS}`)
  );
  assert.equal(env.apiCalls.length, 0);
});

function healthyApi(call) {
  if (call.method === "GET") return { siteUrl: "x", permissionLevel: "siteFullUser" };
  return searchRows([
    [["2026-11-13"], 4, 40, 0.1, 5],
    [["2026-11-14"], 6, 60, 0.1, 5],
    [["2026-11-15"], 0, 0, 0, 0],
  ]);
}

test("source_health reports a healthy source with the contract shape", async () => {
  const env = createEnv({ api: async (call) => healthyApi(call) });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.contractVersion, 1);
  assert.equal(health.ok, true);
  assert.equal(health.checkedAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual(health.credential, { state: "valid", expiresAt: null });
  assert.equal(health.latestDataAt, "2026-11-14");
  assert.deepEqual(health.coverage, { from: null, to: "2026-11-14" });
  assert.deepEqual(health.problems, []);
  assert.equal(health.details.serviceAccount, "reader@acme-demo.iam.gserviceaccount.com");
  assert.equal(health.details.siteCount, 2);
  assert.equal(health.details.tokenOk, true);
  assert.equal(health.details["acme-site.siteUrl"], ACME);
  assert.equal(health.details["acme-site.permissionLevel"], "siteFullUser");
  assert.equal(health.details["acme-site.reportOk"], true);
  assert.equal(health.details["acme-site.latestDataDay"], "2026-11-14");
  assert.equal(health.details["globex-app.siteUrl"], GLOBEX);
  for (const value of Object.values(health.details)) {
    assert.ok(["string", "number", "boolean"].includes(typeof value) || value === null);
  }
  assert.equal(env.apiCalls[0].method, "GET");
  assert.equal(env.apiCalls[0].url, "https://www.googleapis.com/webmasters/v3/sites/https%3A%2F%2Fwww.acme.test%2F");
  const acmeQuery = env.apiCalls.find((call) => call.method === "POST" && call.url.includes("acme.test"));
  assert.deepEqual(acmeQuery.body.dimensions, ["date"]);
  assert.equal(acmeQuery.body.startDate, "2026-11-08");
  assert.equal(acmeQuery.body.endDate, "2026-11-18");
});

test("source_health with no recent data is ok with a null latestDataAt", async () => {
  const env = createEnv({ api: async (call) => (call.method === "GET" ? { permissionLevel: "siteOwner" } : {}) });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, true);
  assert.equal(health.latestDataAt, null);
  assert.deepEqual(health.coverage, { from: null, to: null });
});

test("source_health flags a forbidden site with the grant hint and keeps checking the others", async () => {
  const env = createEnv({
    api: async (call) =>
      call.url.includes("acme.test")
        ? jsonResponse(403, { error: { status: "PERMISSION_DENIED", message: "User does not have sufficient permission" } })
        : healthyApi(call),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "valid");
  assert.equal(health.details["acme-site.reportOk"], false);
  assert.equal(health.details["acme-site.errorStatus"], 403);
  assert.equal(health.details["globex-app.reportOk"], true);
  assert.equal(health.latestDataAt, "2026-11-14");
  assert.equal(health.problems.length, 1);
  assert.match(health.problems[0], /acme-site \(https:\/\/www\.acme\.test\/\): site lookup failed \(403\), add the service account reader@acme-demo\.iam\.gserviceaccount\.com as a user/);
});

test("source_health on a 404 hints at the exact property URL and the service account access", async () => {
  const env = createEnv({
    sites: [{ siteUrl: ACME, project: "acme-site" }],
    api: async () => jsonResponse(404, { error: { status: "NOT_FOUND", message: "Site not found" } }),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, false);
  assert.equal(health.details["acme-site.errorStatus"], 404);
  assert.match(health.problems[0], /site lookup failed \(404\), the site URL must match the Search Console property exactly \(URL-prefix ends with \/\)/);
  assert.match(health.problems[0], /and add the service account reader@acme-demo\.iam\.gserviceaccount\.com as a user of the property/);
});

test("source_health does not add a hint for other statuses", async () => {
  const env = createEnv({
    sites: [{ siteUrl: ACME, project: "acme-site" }],
    api: async () => jsonResponse(500, { error: { message: "boom" } }),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.ok(!health.problems[0].includes("add the service account"));
  assert.ok(!health.problems[0].includes("must match"));
});

test("source_health flags an unverified user and a failing query separately", async () => {
  const unverified = createEnv({
    sites: [{ siteUrl: ACME, project: "acme-site" }],
    api: async (call) => (call.method === "GET" ? { permissionLevel: "siteUnverifiedUser" } : {}),
  });
  const health = await collectSourceHealth(unverified.ctx);
  assert.equal(health.ok, false);
  assert.match(health.problems[0], /unverified user/);
  assert.equal(health.details["acme-site.permissionLevel"], "siteUnverifiedUser");

  const failingQuery = createEnv({
    sites: [{ siteUrl: ACME, project: "acme-site" }],
    api: async (call) => (call.method === "GET" ? { permissionLevel: "siteOwner" } : jsonResponse(400, { error: { message: "bad request" } })),
  });
  const second = await collectSourceHealth(failingQuery.ctx);
  assert.equal(second.ok, false);
  assert.match(second.problems[0], /query failed \(400\): search console error 400 \(searchAnalytics\)$/);
  assert.equal(second.details["acme-site.reportOk"], false);
});

test("source_health describes a failure without a status", async () => {
  const env = createEnv({
    sites: [{ siteUrl: ACME, project: "acme-site" }],
    api: async () => {
      throw new Error("kaput");
    },
  });
  const health = await collectSourceHealth(env.ctx);
  assert.match(health.problems[0], /site lookup failed \(no status\): /);
  assert.equal(health.details["acme-site.errorStatus"], null);
});

test("source_health marks the credential expired on invalid_grant and skips site checks", async () => {
  const env = createEnv({
    token: async () => jsonResponse(400, { error: "invalid_grant", error_description: `Invalid JWT ${TEST_KEYS.privateKey}` }),
  });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "expired");
  assert.equal(health.details.tokenOk, false);
  assert.equal(env.apiCalls.length, 0);
  assert.match(health.problems[0], /^token exchange failed: Token exchange failed \(HTTP 400, invalid_grant\)/);
  assert.ok(!JSON.stringify(health).includes("PRIVATE KEY"));
});

test("source_health marks other token failures as unknown", async () => {
  const env = createEnv({ token: async () => jsonResponse(401, { error: "invalid_client" }) });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.credential.state, "unknown");
  assert.equal(health.ok, false);
});

test("source_health downgrades the credential to unknown when the API keeps answering 401", async () => {
  const env = createEnv({ api: async () => jsonResponse(401, { error: { message: "nope" } }) });
  const health = await collectSourceHealth(env.ctx);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "unknown");
});
