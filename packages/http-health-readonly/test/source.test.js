import assert from "node:assert/strict";
import test from "node:test";
import { CONTRACT_VERSION, collectSourceHealth, collectSourceSnapshot, SAMPLING_NOTE } from "../src/source.js";
import { makeClock, makeStack, makeTarget, NOW, okProbe, tempBase } from "./helpers.js";

const TARGETS = [makeTarget(), makeTarget({ name: "web", url: "https://web.example.test/", project: "proj-b" })];

function assertHealthShape(health) {
  assert.equal(health.contractVersion, CONTRACT_VERSION);
  assert.equal(typeof health.ok, "boolean");
  assert.ok(!Number.isNaN(Date.parse(health.checkedAt)));
  assert.ok(["valid", "expiring", "expired", "unknown"].includes(health.credential.state));
  assert.ok("expiresAt" in health.credential);
  assert.deepEqual(Object.keys(health.coverage).sort(), ["from", "to"]);
  assert.ok(Array.isArray(health.problems));
  for (const value of Object.values(health.details)) {
    assert.ok(value === null || ["string", "number", "boolean"].includes(typeof value));
  }
}

function assertSnapshotShape(snapshot) {
  assert.equal(snapshot.contractVersion, CONTRACT_VERSION);
  assert.ok(!Number.isNaN(Date.parse(snapshot.period.from)) && !Number.isNaN(Date.parse(snapshot.period.to)));
  assert.equal(snapshot.rawRef, null);
  assert.match(snapshot.revision, /^[0-9a-f]{64}$/);
  for (const series of snapshot.series) {
    assert.match(series.dimensions.project, /^[A-Za-z0-9_.-]+$/);
    for (const value of Object.values(series.dimensions)) assert.equal(typeof value, "string");
    for (const point of series.points) {
      assert.ok(["complete", "partial", "unknown"].includes(point.completeness));
      assert.ok(!Number.isNaN(Date.parse(point.from)) && !Number.isNaN(Date.parse(point.to)));
      if (point.value === null) assert.equal(point.completeness, "unknown");
      else assert.equal(typeof point.value, "number");
    }
  }
}

test("source_health runs and records one check per target and reports a valid credential", async () => {
  const temp = tempBase("src-health");
  try {
    const probe = okProbe({ tlsExpiresAt: "2027-02-01T00:00:00.000Z", tlsDaysToExpiry: 75 });
    const stack = makeStack({ dir: temp.dir, targets: TARGETS, probe });
    const health = await collectSourceHealth(stack, NOW);
    assertHealthShape(health);
    assert.equal(health.ok, true);
    assert.deepEqual(health.problems, []);
    assert.deepEqual(health.credential, { state: "valid", expiresAt: "2027-02-01T00:00:00.000Z" });
    assert.equal(health.latestDataAt, "2026-11-18T12:00:00.000Z");
    assert.equal(health.details["target.api.refreshed"], true);
    assert.equal(health.details["target.web.latencyMs"], 120);
    assert.equal(health.details.targetCount, 2);
    assert.equal(probe.calls.length, 2);
    const again = await collectSourceHealth(stack, NOW);
    assert.equal(again.details["target.api.refreshed"], false);
    assert.equal(probe.calls.length, 2);
  } finally {
    temp.cleanup();
  }
});

test("source_health reports failures, expiring and expired certificates and unknown TLS", async () => {
  const temp = tempBase("src-health-bad");
  try {
    const failing = okProbe({ ok: false, status: null, latencyMs: null, errorClass: "dns", tlsExpiresAt: null, tlsDaysToExpiry: null });
    const stackFail = makeStack({ dir: temp.dir, targets: [TARGETS[0]], probe: failing });
    const failed = await collectSourceHealth(stackFail, NOW);
    assertHealthShape(failed);
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.problems, ["api/proj-a: check failed (dns)"]);
    assert.deepEqual(failed.credential, { state: "unknown", expiresAt: null });
    assert.equal(failed.details["target.api.status"], null);
  } finally {
    temp.cleanup();
  }
  const expiring = tempBase("src-health-exp");
  try {
    const probe = okProbe({ tlsExpiresAt: "2026-11-25T00:00:00.000Z", tlsDaysToExpiry: 6 });
    const health = await collectSourceHealth(makeStack({ dir: expiring.dir, targets: TARGETS, probe }), NOW);
    assert.equal(health.credential.state, "expiring");
    assert.equal(health.ok, false);
    assert.match(health.problems[0], /certificate expires in 6 days/);
  } finally {
    expiring.cleanup();
  }
  const expired = tempBase("src-health-expd");
  try {
    const probe = okProbe({ tlsExpiresAt: "2026-11-17T00:00:00.000Z", tlsDaysToExpiry: -1 });
    const health = await collectSourceHealth(makeStack({ dir: expired.dir, targets: [TARGETS[0]], probe }), NOW);
    assert.equal(health.credential.state, "expired");
  } finally {
    expired.cleanup();
  }
});

test("source_health picks the soonest certificate across targets and flags unrecorded results", async () => {
  const temp = tempBase("src-health-soon");
  try {
    let count = 0;
    const probe = async () => {
      count += 1;
      return count === 1
        ? { status: 200, latencyMs: 10, ok: true, errorClass: null, tlsExpiresAt: "2027-03-01T00:00:00.000Z", tlsDaysToExpiry: 100 }
        : { status: 200, latencyMs: 10, ok: true, errorClass: null, tlsExpiresAt: "2027-01-01T00:00:00.000Z", tlsDaysToExpiry: 44 };
    };
    const stack = makeStack({ dir: temp.dir, targets: TARGETS, probe });
    const health = await collectSourceHealth(stack, NOW);
    assert.equal(health.credential.expiresAt, "2027-01-01T00:00:00.000Z");
    assert.equal(health.credential.state, "valid");
  } finally {
    temp.cleanup();
  }
  const broken = tempBase("src-health-store");
  try {
    const stack = makeStack({ dir: broken.dir, targets: [TARGETS[0]], probe: okProbe() });
    stack.history.record = async () => {
      throw new Error("disk full");
    };
    const health = await collectSourceHealth(stack, NOW);
    assert.equal(health.ok, false);
    assert.match(health.problems[0], /could not be stored/);
  } finally {
    broken.cleanup();
  }
});

test("source_snapshot builds one series per metric and target with unknown for days without checks", async () => {
  const temp = tempBase("src-snap");
  try {
    const clock = makeClock();
    const stack = makeStack({ dir: temp.dir, targets: TARGETS, probe: okProbe(), clock });
    const put = (target, project, at, extra = {}) =>
      stack.history.record({ target, project, at, status: 200, latencyMs: 100, ok: true, errorClass: null, tlsDaysToExpiry: 30, ...extra });
    await put("api", "proj-a", "2026-11-16T10:00:00.000Z");
    await put("api", "proj-a", "2026-11-16T11:00:00.000Z", { ok: false, latencyMs: null, tlsDaysToExpiry: null, errorClass: "timeout" });
    await put("api", "proj-a", "2026-11-18T09:00:00.000Z", { latencyMs: 400 });
    const snapshot = await collectSourceSnapshot(stack, { from: "2026-11-16", to: "2026-11-18" }, NOW);
    assertSnapshotShape(snapshot);
    assert.equal(snapshot.series.length, 12);
    assert.equal(snapshot.period.from, "2026-11-16T00:00:00.000Z");
    assert.equal(snapshot.period.to, "2026-11-19T00:00:00.000Z");
    const find = (target, metric) => snapshot.series.find((item) => item.dimensions.target === target && item.metric === metric);
    assert.deepEqual(find("api", "checks").dimensions, { project: "proj-a", target: "api" });
    assert.deepEqual(find("api", "checks").points.map((point) => [point.value, point.completeness]), [[2, "complete"], [null, "unknown"], [1, "partial"]]);
    assert.deepEqual(find("api", "uptime_pct").points.map((point) => point.value), [50, null, 100]);
    assert.deepEqual(find("api", "failures").points.map((point) => point.value), [1, null, 0]);
    assert.deepEqual(find("api", "latency_p95_ms").points.map((point) => point.value), [100, null, 400]);
    assert.deepEqual(find("api", "tls_days_to_expiry").points.map((point) => point.value), [30, null, 30]);
    assert.ok(find("web", "checks").points.every((point) => point.value === null && point.completeness === "unknown"));
    assert.ok(snapshot.notes.includes(SAMPLING_NOTE));
    assert.ok(snapshot.notes.some((note) => note.startsWith("web/proj-b: no stored checks")));
    assert.equal(find("api", "checks").unit, "checks");
    assert.equal(find("api", "uptime_pct").unit, "percent");
    assert.equal(find("api", "latency_p50_ms").unit, "ms");
    assert.equal(find("api", "tls_days_to_expiry").unit, "days");
    const again = await collectSourceSnapshot(stack, { from: "2026-11-16", to: "2026-11-18" }, new Date(NOW.getTime() + 5000));
    assert.equal(again.revision, snapshot.revision);
  } finally {
    temp.cleanup();
  }
});

test("a day whose checks never reached the server has unknown latency and TLS but known uptime", async () => {
  const temp = tempBase("src-snap-null");
  try {
    const stack = makeStack({ dir: temp.dir, targets: [TARGETS[0]], probe: okProbe() });
    await stack.history.record({ target: "api", project: "proj-a", at: "2026-11-17T10:00:00.000Z", status: null, latencyMs: null, ok: false, errorClass: "dns", tlsDaysToExpiry: null });
    const snapshot = await collectSourceSnapshot(stack, { from: "2026-11-17", to: "2026-11-17" }, NOW);
    assertSnapshotShape(snapshot);
    const value = (metric) => snapshot.series.find((item) => item.metric === metric).points[0];
    assert.deepEqual([value("uptime_pct").value, value("uptime_pct").completeness], [0, "complete"]);
    assert.deepEqual([value("latency_p50_ms").value, value("latency_p50_ms").completeness], [null, "unknown"]);
    assert.equal(value("tls_days_to_expiry").value, null);
  } finally {
    temp.cleanup();
  }
});

test("source_snapshot validates the range and defaults generatedAt to now", async () => {
  const temp = tempBase("src-snap-range");
  try {
    const stack = makeStack({ dir: temp.dir, targets: [TARGETS[0]], probe: okProbe() });
    await assert.rejects(collectSourceSnapshot(stack, { from: "2026-11-18", to: "2026-11-01" }), /before from/);
    const snapshot = await collectSourceSnapshot(stack, { from: "2026-11-01", to: "2026-11-02" });
    assert.ok(Date.now() - Date.parse(snapshot.generatedAt) < 60000);
    const health = await collectSourceHealth(stack);
    assert.ok(Date.now() - Date.parse(health.checkedAt) < 60000);
  } finally {
    temp.cleanup();
  }
});

test("a certificate with 12 hours left is expiring, not expired, and only a past instant is expired", async () => {
  const left = tempBase("src-health-12h");
  try {
    const expiresAt = new Date(NOW.getTime() + 12 * 3600000).toISOString();
    const probe = okProbe({ tlsExpiresAt: expiresAt, tlsDaysToExpiry: 0 });
    const health = await collectSourceHealth(makeStack({ dir: left.dir, targets: [TARGETS[0]], probe }), NOW);
    assert.deepEqual(health.credential, { state: "expiring", expiresAt });
    assert.equal(health.details["target.api.tlsDaysToExpiry"], 0);
    assert.deepEqual(health.problems, ["api/proj-a: certificate expires in 0 days"]);
  } finally {
    left.cleanup();
  }
  const past = tempBase("src-health-past");
  try {
    const expiresAt = new Date(NOW.getTime() - 1000).toISOString();
    const probe = okProbe({ tlsExpiresAt: expiresAt, tlsDaysToExpiry: -1 });
    const health = await collectSourceHealth(makeStack({ dir: past.dir, targets: [TARGETS[0]], probe }), NOW);
    assert.equal(health.credential.state, "expired");
    assert.deepEqual(health.problems, ["api/proj-a: certificate expired"]);
  } finally {
    past.cleanup();
  }
});
