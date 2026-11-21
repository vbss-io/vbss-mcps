import { test } from "node:test";
import assert from "node:assert/strict";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import {
  assertHealthShape,
  assertSnapshotShape,
  dayRow,
  gqlRows,
  healthyRoute,
  json,
  makeContext,
  NOW,
  restFail,
  restOk,
  TOKEN,
  ZONE_A,
  ZONE_B,
} from "./helpers.js";

test("source_health reports a valid token, reachable zones and the latest data day", async () => {
  const ctx = makeContext(healthyRoute);
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, true);
  assert.equal(health.checkedAt, "2026-11-18T12:00:00.000Z");
  assert.deepEqual(health.credential, { state: "valid", expiresAt: null });
  assert.equal(health.latestDataAt, "2026-11-17T00:00:00.000Z");
  assert.equal(health.details["token.mode"], "user");
  assert.equal(health.details["token.status"], "active");
  assert.equal(health.details[`zone.${ZONE_A}.reachable`], true);
  assert.equal(health.details[`zone.${ZONE_A}.name`], "example.test");
  assert.equal(health.details[`zone.${ZONE_B}.analyticsOk`], true);
  assert.equal(health.details[`zone.${ZONE_A}.latestDataDate`], "2026-11-17");
  assert.equal(health.details.zoneCount, 2);
  assert.deepEqual(health.problems, []);
  const verify = ctx.calls.find((call) => call.path === "/user/tokens/verify");
  assert.equal(verify.method, "GET");
  assert.ok(ctx.calls.every((call) => call.method === "GET" || call.path === "/graphql"));
  assert.ok(!JSON.stringify(health).includes(TOKEN));
});

test("source_health uses the account verify endpoint when an account id is configured", async () => {
  const ctx = makeContext(
    (call) => (call.path === "/accounts/acc1/tokens/verify" ? restOk({ status: "active" }) : healthyRoute(call)),
    { accountId: "acc1" }
  );
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.ok, true);
  assert.equal(health.details["token.mode"], "account");
});

test("source_health flags a token that expires soon and one already past expiry", async () => {
  const soon = makeContext((call) =>
    call.path === "/user/tokens/verify" ? restOk({ status: "active", expires_on: "2026-11-25T00:00:00Z" }) : healthyRoute(call)
  );
  const expiring = await collectSourceHealth(soon, NOW);
  assert.deepEqual(expiring.credential, { state: "expiring", expiresAt: "2026-11-25T00:00:00.000Z" });
  assert.equal(expiring.ok, true);
  const past = makeContext((call) =>
    call.path === "/user/tokens/verify" ? restOk({ status: "active", expires_on: "2026-11-01T00:00:00Z" }) : healthyRoute(call)
  );
  const expired = await collectSourceHealth(past, NOW);
  assert.equal(expired.credential.state, "expired");
  assert.equal(expired.ok, false);
  const far = makeContext((call) =>
    call.path === "/user/tokens/verify" ? restOk({ status: "active", expires_on: "2027-06-01T00:00:00Z" }) : healthyRoute(call)
  );
  assert.equal((await collectSourceHealth(far, NOW)).credential.state, "valid");
});

test("source_health maps token statuses and auth failures to credential states", async () => {
  const expiredStatus = makeContext(() => restOk({ status: "expired" }));
  const a = await collectSourceHealth(expiredStatus, NOW);
  assert.equal(a.credential.state, "expired");
  assert.equal(a.ok, false);
  assertHealthShape(a);

  const disabled = makeContext(() => restOk({ status: "disabled" }));
  const b = await collectSourceHealth(disabled, NOW);
  assert.equal(b.credential.state, "unknown");
  assert.match(b.problems[0], /status "disabled"/);

  const missingStatus = makeContext(() => restOk(null));
  const c = await collectSourceHealth(missingStatus, NOW);
  assert.equal(c.credential.state, "unknown");
  assert.equal(c.details["token.status"], null);
  assert.match(c.problems[0], /status "unknown"/);

  const expiredError = makeContext(() => restFail(401, `This API Token has expired ${TOKEN}`, 1000));
  const d = await collectSourceHealth(expiredError, NOW);
  assert.equal(d.credential.state, "expired");
  assert.equal(d.ok, false);
  assert.ok(!JSON.stringify(d).includes(TOKEN));
  assert.equal(d.details[`zone.${ZONE_A}.reachable`], false);
  assert.match(d.details[`zone.${ZONE_A}.error`], /skipped/);

  const unknownError = makeContext(() => restFail(401, "Invalid API Token", 1000));
  const e = await collectSourceHealth(unknownError, NOW);
  assert.equal(e.credential.state, "unknown");
  assert.match(e.problems[0], /token verification failed: unauthorized \(\/user\/tokens\/verify\)/);
  assert.equal(ctxCalls(unknownError, "/zones/"), 0);

  const serverError = makeContext(() => restFail(500, "boom", 1));
  assert.equal((await collectSourceHealth(serverError, NOW)).credential.state, "unknown");
});

function ctxCalls(ctx, prefix) {
  return ctx.calls.filter((call) => call.path.startsWith(prefix)).length;
}

test("source_health marks an unreachable zone and failing analytics as problems", async () => {
  const ctx = makeContext((call) => {
    if (call.path === `/zones/${ZONE_B}`) return restFail(404, "Zone not found", 1003);
    if (call.path === "/graphql" && call.body.variables.zoneTag === ZONE_A) {
      return json({ data: null, errors: [{ message: "does not have access to the path" }] });
    }
    return healthyRoute(call);
  });
  const health = await collectSourceHealth(ctx, NOW);
  assertHealthShape(health);
  assert.equal(health.ok, false);
  assert.equal(health.credential.state, "valid");
  assert.equal(health.details[`zone.${ZONE_B}.reachable`], false);
  assert.equal(health.details[`zone.${ZONE_A}.analyticsOk`], false);
  assert.equal(health.problems.length, 2);
  assert.match(health.problems.join("|"), /zone not reachable/);
  assert.match(health.problems.join("|"), /analytics query failed/);
  assert.equal(health.latestDataAt, "2026-11-17T00:00:00.000Z");
});

test("source_health leaves latestDataAt null when the analytics answer has no rows", async () => {
  const ctx = makeContext((call) => (call.path === "/graphql" ? gqlRows([]) : healthyRoute(call)), {
    zones: [{ zoneTag: ZONE_A, project: "alpha" }],
  });
  const health = await collectSourceHealth(ctx, NOW);
  assert.equal(health.ok, true);
  assert.equal(health.latestDataAt, null);
  assert.equal(health.details[`zone.${ZONE_A}.latestDataDate`], null);
});

function trafficRoute(call) {
  if (call.path !== "/graphql") return healthyRoute(call);
  const { zoneTag, from } = call.body.variables;
  const base = zoneTag === ZONE_A ? 1 : 2;
  if (from === "2026-09-01") return gqlRows([dayRow("2026-09-01", base), dayRow("2026-09-30", base)]);
  if (from === "2026-10-01") return gqlRows([dayRow("2026-10-10", base)]);
  if (from === "2026-11-01") return gqlRows([dayRow("2026-11-02", base), dayRow("2026-11-17", base)]);
  throw new Error(`unexpected window ${from}`);
}

test("source_snapshot builds monthly series per zone with the project dimension", async () => {
  const ctx = makeContext(trafficRoute);
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.equal(snapshot.period.from, "2026-09-01T00:00:00.000Z");
  assert.equal(snapshot.period.to, "2026-11-18T23:59:59.000Z");
  assert.equal(snapshot.generatedAt, "2026-11-18T12:00:00.000Z");
  assert.equal(snapshot.rawRef, null);
  const requests = snapshot.series.find((s) => s.metric === "requests" && s.dimensions.project === "alpha");
  assert.deepEqual(requests.dimensions, { project: "alpha", zone: ZONE_A });
  assert.equal(requests.unit, "requests");
  assert.deepEqual(requests.points, [
    { from: "2026-09-01", to: "2026-09-30", value: 200, completeness: "complete" },
    { from: "2026-10-01", to: "2026-10-31", value: 100, completeness: "complete" },
    { from: "2026-11-01", to: "2026-11-18", value: 200, completeness: "partial" },
  ]);
  const betaBytes = snapshot.series.find((s) => s.metric === "bytes" && s.dimensions.project === "beta");
  assert.equal(betaBytes.unit, "bytes");
  assert.equal(betaBytes.points[0].value, 4000);
  const legacy = ["bytes", "cached_requests", "page_views", "requests", "threats", "unique_visitors_daily_sum"];
  const monthly = snapshot.series.filter((s) => s.dimensions.zone !== undefined && s.points.length === 3);
  assert.deepEqual([...new Set(monthly.filter((s) => legacy.includes(s.metric)).map((s) => s.metric))].sort(), legacy);
  assert.equal(monthly.filter((s) => legacy.includes(s.metric)).length, 12);
  assert.ok(snapshot.notes.some((note) => /sum of the daily unique visitors/.test(note)));
  const legacyKeys = snapshot.series.filter((s) => legacy.includes(s.metric)).map((s) => `${s.dimensions.project}|${s.dimensions.zone}|${s.metric}`);
  assert.deepEqual(legacyKeys, [...legacyKeys].sort());
  assert.ok(ctx.calls.every((call) => !/mutation/i.test(JSON.stringify(call.body ?? ""))));
});

test("source_snapshot never reports zero for months that failed or came back empty", async () => {
  const ctx = makeContext(
    (call) => {
      const { from } = call.body.variables;
      if (from === "2026-09-01") return json({ data: null, errors: [{ message: "retention exceeded" }] });
      if (from === "2026-10-01") return gqlRows([]);
      return gqlRows([dayRow("2026-11-05")]);
    },
    { zones: [{ zoneTag: ZONE_A, project: "alpha" }] }
  );
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-09-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  const requests = snapshot.series.find((s) => s.metric === "requests");
  assert.deepEqual(
    requests.points.map((p) => [p.value, p.completeness]),
    [
      [null, "unknown"],
      [null, "unknown"],
      [100, "partial"],
    ]
  );
  assert.ok(snapshot.notes.some((note) => /analytics query failed for 2026-09: graphql error \(1\)/.test(note)));
  assert.ok(snapshot.notes.some((note) => /no analytics rows returned for 2026-10/.test(note)));
});

test("source_snapshot marks a clipped past month as partial and a full past month as complete", async () => {
  const ctx = makeContext(() => gqlRows([dayRow("2026-10-20")]), { zones: [{ zoneTag: ZONE_A, project: "alpha" }] });
  const clipped = await collectSourceSnapshot(ctx, { from: "2026-10-05", to: "2026-10-31" }, NOW);
  assert.equal(clipped.series[0].points[0].completeness, "partial");
  const full = await collectSourceSnapshot(ctx, { from: "2026-10-01T00:00:00Z", to: "2026-10-31" }, NOW);
  assert.equal(full.series[0].points[0].completeness, "complete");
});

test("source_snapshot revision is stable for equal data and changes with the data", async () => {
  const first = await collectSourceSnapshot(makeContext(trafficRoute), { from: "2026-09-01", to: "2026-11-18" }, NOW);
  const later = await collectSourceSnapshot(
    makeContext(trafficRoute),
    { from: "2026-09-01", to: "2026-11-18" },
    new Date("2026-11-18T18:00:00Z")
  );
  assert.equal(first.revision, later.revision);
  const changed = await collectSourceSnapshot(
    makeContext((call) => (call.path === "/graphql" ? gqlRows([dayRow("2026-11-02", 9)]) : healthyRoute(call))),
    { from: "2026-09-01", to: "2026-11-18" },
    NOW
  );
  assert.notEqual(first.revision, changed.revision);
});

test("source_snapshot rejects an invalid or oversized range", async () => {
  const ctx = makeContext(trafficRoute);
  await assert.rejects(collectSourceSnapshot(ctx, { from: "2026-11-18", to: "2026-09-01" }, NOW), /before from/);
  await assert.rejects(collectSourceSnapshot(ctx, { from: "2024-01-01", to: "2026-11-18" }, NOW), /maximum is 400/);
  assert.equal(ctx.calls.length, 0);
});

test("source_snapshot reports an auth failure as unknown points and a redacted note", async () => {
  const ctx = makeContext(() => restFail(403, `forbidden ${TOKEN}`, 10000), {
    zones: [{ zoneTag: ZONE_A, project: "alpha" }],
  });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-11-18" }, NOW);
  assertSnapshotShape(snapshot);
  assert.ok(snapshot.series.every((s) => s.points.every((p) => p.value === null)));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
  assert.equal(snapshot.notes.filter((note) => /analytics query failed/.test(note)).length, 2);
});

test("source_snapshot with no configured zones yields an empty series list", async () => {
  const ctx = makeContext(trafficRoute, { zones: [] });
  const snapshot = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.deepEqual(snapshot.series, []);
  assert.deepEqual(snapshot.notes, []);
});

function leakyBody(call) {
  if (call.path === "/graphql") {
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers(),
      text: async () => {
        throw new Error(`stream reset with Bearer ${TOKEN}`);
      },
    };
  }
  return healthyRoute(call);
}

test("a body read failure never leaks the token into snapshot notes or health details", async () => {
  const context = makeContext(leakyBody);
  const snapshot = await collectSourceSnapshot(context, { from: "2026-11-01", to: "2026-11-18" }, NOW);
  assert.ok(snapshot.notes.some((note) => /network error \(graphql\)/.test(note)));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
  const health = await collectSourceHealth(makeContext(leakyBody), NOW);
  assert.ok(JSON.stringify(health.details).includes("network error (graphql)"));
  assert.ok(!JSON.stringify(health).includes(TOKEN));
});
