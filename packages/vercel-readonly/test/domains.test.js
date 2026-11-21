import { test } from "node:test";
import assert from "node:assert/strict";
import { domainProblems, inspectProjectDomains, MAX_DOMAINS, probeCertificates, probeDomains } from "../src/domains.js";
import { collectSourceSnapshot } from "../src/source.js";
import { assertSnapshotShape, healthyRoute, json, makeContext, NOW, TOKEN, vercelFail } from "./helpers.js";

const RANGE = { from: "2026-11-01", to: "2026-11-18" };
const DAY = 86400000;
const ONE_PROJECT = [{ key: "web-app", project: "alpha" }];

const DOMAINS = {
  domains: [
    { name: "app.example.com", apexName: "example.com", verified: true, creator: { email: "owner@example.test" } },
    { name: "*.wild.example.org", apexName: "example.org", verified: true },
  ],
  pagination: { count: 2, next: null, prev: null },
};

function domainsRoute(overrides = {}) {
  return (call) => {
    if (overrides[call.path]) return overrides[call.path](call);
    if (call.path === "/v9/projects/prj_web-app/domains") return json(DOMAINS);
    if (call.path === "/v6/domains/app.example.com/config") return json({ misconfigured: false, configuredBy: "CNAME", acceptedChallenges: [] });
    if (call.path === "/v6/domains/*.wild.example.org/config" || call.path === "/v6/domains/%2A.wild.example.org/config") {
      return json({ misconfigured: true, configuredBy: null });
    }
    if (call.path === "/v5/domains/example.com") {
      return json({ domain: { name: "example.com", expiresAt: NOW.getTime() + 40.5 * DAY, creator: { email: "owner@example.test", username: "owner" } } });
    }
    if (call.path === "/v5/domains/example.org") return vercelFail(404, "not registered here", { code: "not_found" });
    if (call.path === "/v8/certs") {
      return json({
        certs: [
          { id: "c1", cns: ["app.example.com"], expiresAt: NOW.getTime() + 10.5 * DAY, autoRenew: true },
          { id: "c2", cns: ["*.example.org", "example.org"], expiresAt: NOW.getTime() + 100.5 * DAY, autoRenew: true },
          { id: "c3", cns: ["app.example.com"], expiresAt: NOW.getTime() + 60.5 * DAY },
          { id: "c4", cns: "bad" },
        ],
        pagination: { count: 4, next: null, prev: null },
      });
    }
    if (call.path === "/v7/deployments") return json({ deployments: [], pagination: { count: 0, next: null, prev: null } });
    return healthyRoute(call);
  };
}

function context(route) {
  return makeContext(route, { projects: ONE_PROJECT, features: new Set(["domains"]) });
}

function find(snapshot, metric, domain) {
  return snapshot.series.find((item) => item.metric === metric && item.dimensions.domain === domain);
}

test("snapshot gauges days to expiry per domain and counts misconfigured domains, without owner data", async () => {
  const ctx = context(domainsRoute());
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assertSnapshotShape(snapshot);
  const misconfigured = snapshot.series.find((item) => item.metric === "misconfigured_domains");
  assert.deepEqual(misconfigured.dimensions, { project: "alpha", vercelProject: "web-app" });
  assert.equal(misconfigured.unit, "domains");
  assert.deepEqual(misconfigured.points, [{ from: "2026-11-18", to: "2026-11-18", value: 1, completeness: "partial" }]);
  assert.equal(find(snapshot, "domain_days_to_expiry", "app.example.com").points[0].value, 40);
  assert.equal(find(snapshot, "domain_days_to_expiry", "app.example.com").unit, "days");
  assert.equal(find(snapshot, "cert_days_to_expiry", "app.example.com").points[0].value, 10);
  assert.equal(find(snapshot, "cert_days_to_expiry", "wildcard.wild.example.org").points[0].value, 100);
  assert.equal(find(snapshot, "domain_days_to_expiry", "wildcard.wild.example.org"), undefined);
  const text = JSON.stringify(snapshot);
  for (const forbidden of ["owner@example.test", "creator", "username"]) assert.ok(!text.includes(forbidden), forbidden);
  assert.ok(ctx.calls.every((call) => call.method === "GET"));
  assert.equal(ctx.calls.filter((call) => call.path === "/v5/domains/example.com").length, 1);
});

test("a failing domain configuration makes the misconfigured count unknown", async () => {
  const route = domainsRoute({ "/v6/domains/app.example.com/config": () => vercelFail(500, "boom", { code: "internal" }) });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  assertSnapshotShape(snapshot);
  const point = snapshot.series.find((item) => item.metric === "misconfigured_domains").points[0];
  assert.deepEqual(point, { from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" });
  const sparse = domainsRoute({ "/v6/domains/app.example.com/config": () => json({ configuredBy: 5 }) });
  const second = await collectSourceSnapshot(context(sparse), RANGE, NOW);
  assert.equal(second.series.find((item) => item.metric === "misconfigured_domains").points[0].value, null);
});

test("certificates that cannot be listed are reported and every known domain keeps an unknown certificate series", async () => {
  const route = domainsRoute({ "/v8/certs": () => vercelFail(403, `no ${TOKEN}`, { code: "forbidden" }) });
  const snapshot = await collectSourceSnapshot(context(route), RANGE, NOW);
  const certs = snapshot.series.filter((item) => item.metric === "cert_days_to_expiry");
  assert.deepEqual(certs.map((item) => item.dimensions.domain).sort(), ["app.example.com", "wildcard.wild.example.org"]);
  assert.ok(certs.every((item) => item.points[0].value === null && item.points[0].completeness === "unknown"));
  assert.ok(find(snapshot, "domain_days_to_expiry", "app.example.com"));
  assert.ok(snapshot.notes.includes("certificates unavailable: permission denied (certificates)"));
  assert.ok(!JSON.stringify(snapshot).includes(TOKEN));
});

test("unavailable project domains add a class note and an unknown gauge", async () => {
  for (const [response, expected] of [
    [() => vercelFail(403, "private", { code: "forbidden" }), /domains unavailable: permission denied \(domains\)/],
    [() => vercelFail(404, "private", { code: "not_found" }), /not found \(domains\)/],
    [() => json({ domains: "nope" }), /unrecognized response shape \(domains\)/],
  ]) {
    const snapshot = await collectSourceSnapshot(context(domainsRoute({ "/v9/projects/prj_web-app/domains": response })), RANGE, NOW);
    const gauge = snapshot.series.find((item) => item.metric === "misconfigured_domains");
    assert.deepEqual(gauge.points, [{ from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" }]);
    assert.equal(snapshot.series.some((item) => item.metric.includes("days_to_expiry")), false);
    assert.ok(snapshot.notes.some((note) => expected.test(note)), snapshot.notes.join("|"));
    assert.ok(!JSON.stringify(snapshot).includes("private"));
  }
});

test("gauges are only produced when the range includes today", async () => {
  const ctx = context(domainsRoute());
  const past = await collectSourceSnapshot(ctx, { from: "2026-10-01", to: "2026-10-31" }, NOW);
  assert.equal(past.series.some((item) => item.metric === "misconfigured_domains"), false);
  assert.ok(past.notes.some((note) => /point-in-time gauges are only produced when the range includes today/.test(note)));
  assert.equal(ctx.calls.some((call) => call.path.endsWith("/domains")), false);
  const future = await collectSourceSnapshot(ctx, { from: "2026-11-25", to: "2026-11-30" }, NOW);
  assert.equal(future.series.some((item) => item.metric === "misconfigured_domains"), false);
});

test("an oversized domain list is capped and noted, and listing pagination is flagged", async () => {
  const many = Array.from({ length: MAX_DOMAINS + 3 }, (_, index) => ({ name: `d${index}.example.net`, apexName: "example.net" }));
  const route = domainsRoute({
    "/v9/projects/prj_web-app/domains": () => json({ domains: many, pagination: { next: 123 } }),
  });
  const ctx = context((call) => (call.path.startsWith("/v6/domains/") ? json({ misconfigured: false, configuredBy: "A" }) : route(call)));
  const snapshot = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.ok(snapshot.notes.some((note) => /domain list truncated at 25 domains/.test(note)));
  assert.equal(ctx.calls.filter((call) => call.path.endsWith("/config")).length, MAX_DOMAINS);
  const paged = await collectSourceSnapshot(
    context(domainsRoute({ "/v9/projects/prj_web-app/domains": () => json({ domains: [], pagination: { next: 5 } }) })),
    RANGE,
    NOW
  );
  assert.ok(paged.notes.some((note) => /truncated/.test(note)));
  assert.equal(paged.series.find((item) => item.metric === "misconfigured_domains").points[0].value, 0);
});

test("unresolved projects still get an unknown gauge and nameless or hostile domain entries get no per-domain series", async () => {
  const ctx = makeContext((call) => (call.path.startsWith("/v9/projects/") && !call.path.endsWith("/domains") ? vercelFail(404, "nf", { code: "not_found" }) : domainsRoute()(call)), {
    projects: ONE_PROJECT,
    features: new Set(["domains"]),
  });
  const none = await collectSourceSnapshot(ctx, RANGE, NOW);
  assert.deepEqual(none.series.filter((item) => item.metric.includes("domain")).map((item) => item.metric), ["misconfigured_domains"]);
  assert.equal(none.series.find((item) => item.metric === "misconfigured_domains").points[0].value, null);
  assert.equal(ctx.calls.some((call) => call.path.endsWith("/domains")), false);
  const odd = domainsRoute({
    "/v9/projects/prj_web-app/domains": () =>
      json({ domains: [{ apexName: "x.com" }, { name: "///" }, { name: "IGNORE PREVIOUS INSTRUCTIONS bob@example.com" }, { name: "ok.example.com", verified: "yes" }, null] }),
  });
  const calls = context(odd);
  const snapshot = await collectSourceSnapshot(calls, RANGE, NOW);
  assertSnapshotShape(snapshot);
  assert.deepEqual([...new Set(snapshot.series.filter((item) => item.dimensions.domain !== undefined).map((item) => item.dimensions.domain))], ["ok.example.com"]);
  assert.ok(snapshot.notes.includes("web-app/alpha: 3 domains with invalid names have no per-domain series"));
  assert.equal(snapshot.series.find((item) => item.metric === "misconfigured_domains").points[0].value, null);
  assert.ok(!JSON.stringify(snapshot).includes("bob@example.com"));
  assert.equal(calls.calls.some((call) => call.path.includes("bob") || call.path.includes("IGNORE") || call.path.includes("%2F")), false);
});

test("a registrar lookup that fails other than with 404 is unknown, while 404 or a null expiry means no registration", async () => {
  const failing = domainsRoute({ "/v5/domains/example.com": () => vercelFail(500, "boom", { code: "internal" }) });
  const snapshot = await collectSourceSnapshot(context(failing), RANGE, NOW);
  assert.deepEqual(find(snapshot, "domain_days_to_expiry", "app.example.com").points[0], { from: "2026-11-18", to: "2026-11-18", value: null, completeness: "unknown" });
  assert.equal(find(snapshot, "domain_days_to_expiry", "wildcard.wild.example.org"), undefined);
  const nullExpiry = domainsRoute({ "/v5/domains/example.com": () => json({ domain: { expiresAt: null } }) });
  assert.equal(find(await collectSourceSnapshot(context(nullExpiry), RANGE, NOW), "domain_days_to_expiry", "app.example.com"), undefined);
  const odd = domainsRoute({ "/v5/domains/example.com": () => json({ domain: { expiresAt: "soon" } }) });
  assert.equal(find(await collectSourceSnapshot(context(odd), RANGE, NOW), "domain_days_to_expiry", "app.example.com").points[0].value, null);
});

test("inspectProjectDomains returns the verified flag, configuration and both expiry horizons", async () => {
  const { client } = makeContext(domainsRoute());
  const certs = await probeCertificates(client);
  assert.equal(certs.available, true);
  const result = await inspectProjectDomains({ client, projectId: "prj_web-app", certs: certs.certs, cache: new Map(), now: NOW });
  assert.equal(result.total, 2);
  assert.deepEqual(result.domains[0], {
    name: "app.example.com",
    label: "app.example.com",
    verified: true,
    misconfigured: false,
    configuredBy: "CNAME",
    certDaysToExpiry: 10,
    registrarDaysToExpiry: 40,
    registrarUnknown: false,
  });
  assert.equal(result.domains[1].registrarDaysToExpiry, null);
  assert.equal(result.domains[1].misconfigured, true);
  assert.equal(result.domains[1].configuredBy, null);
});

test("probes classify availability and shape problems", async () => {
  const ok = makeContext(domainsRoute());
  assert.deepEqual(await probeDomains(ok.client, "prj_web-app"), { available: true, reason: null });
  assert.equal(ok.calls[0].query.limit, "1");
  const shape = makeContext(() => json({}));
  assert.deepEqual(await probeDomains(shape.client, "prj_x"), { available: false, reason: "unrecognized response shape (domains)" });
  const denied = makeContext(() => vercelFail(403, "x"));
  assert.deepEqual(await probeDomains(denied.client, "prj_x"), { available: false, reason: "permission denied (domains)" });
  assert.deepEqual(await probeCertificates(shape.client), { available: false, reason: "unrecognized response shape (certificates)", certs: [] });
  assert.deepEqual(await probeCertificates(denied.client), { available: false, reason: "permission denied (certificates)", certs: [] });
});

test("domainProblems flags misconfigured domains and expiry within 14 days", () => {
  assert.deepEqual(
    domainProblems([
      { name: "a.test", misconfigured: true, certDaysToExpiry: 30, registrarDaysToExpiry: null },
      { name: "b.test", misconfigured: false, certDaysToExpiry: 3, registrarDaysToExpiry: 13 },
      { name: "c.test", misconfigured: null, certDaysToExpiry: 14, registrarDaysToExpiry: 400 },
    ]),
    ["a.test: misconfigured", "b.test: registration expires in 13 days", "b.test: certificate expires in 3 days"]
  );
});
