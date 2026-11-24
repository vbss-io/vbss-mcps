import { createHash } from "node:crypto";
import { parseRange, zonedMidnight, addDays } from "./util.js";

export const CONTRACT_VERSION = 1;
export const SAMPLING_NOTE =
  "uptime is a sample of the checks the collector triggered, not continuous monitoring; a day without checks is unknown";
export const SAMPLE_GRACE_MS = 1000;

const EXPIRING_DAYS = 14;

const METRICS = [
  { metric: "checks", unit: "checks", field: "checks" },
  { metric: "uptime_pct", unit: "percent", field: "uptime_pct" },
  { metric: "latency_p50_ms", unit: "ms", field: "latency_p50_ms" },
  { metric: "latency_p95_ms", unit: "ms", field: "latency_p95_ms" },
  { metric: "failures", unit: "checks", field: "failures" },
  { metric: "tls_days_to_expiry", unit: "days", field: "tls_days_to_expiry" },
];

const EXPIRING_MS = EXPIRING_DAYS * 86400000;

function expiryMs(check) {
  const time = typeof check.tlsExpiresAt === "string" ? Date.parse(check.tlsExpiresAt) : Number.NaN;
  return Number.isNaN(time) ? null : time;
}

function credentialOf(checks, nowMs) {
  const known = checks.filter((check) => expiryMs(check) !== null);
  if (known.length === 0) return { state: "unknown", expiresAt: null };
  const soonest = known.reduce((min, check) => (expiryMs(check) < expiryMs(min) ? check : min));
  const remaining = expiryMs(soonest) - nowMs;
  if (remaining <= 0) return { state: "expired", expiresAt: soonest.tlsExpiresAt };
  if (remaining <= EXPIRING_MS) return { state: "expiring", expiresAt: soonest.tlsExpiresAt };
  return { state: "valid", expiresAt: soonest.tlsExpiresAt };
}

function targetProblems(target, check, recorded, nowMs) {
  const problems = [];
  const label = `${target.name}/${target.project}`;
  if (!check.ok) problems.push(`${label}: check failed (${check.errorClass ?? "unknown"})`);
  const expiry = expiryMs(check);
  if (expiry !== null && expiry - nowMs <= EXPIRING_MS) {
    const days = Math.max(0, Math.floor((expiry - nowMs) / 86400000));
    problems.push(
      expiry <= nowMs ? `${label}: certificate expired` : `${label}: certificate expires in ${days} days`
    );
  }
  if (!recorded) problems.push(`${label}: result could not be stored in the state directory`);
  return problems;
}

export async function collectSourceHealth({ service, config }, now = new Date()) {
  const results = await Promise.all(config.targets.map((target) => service.ensureFresh(target)));
  const details = { targetCount: config.targets.length, timezone: config.timezone, timeoutMs: config.timeoutMs };
  const problems = [];
  let latestDataAt = null;
  config.targets.forEach((target, index) => {
    const { check, recorded, refreshed } = results[index];
    const prefix = `target.${target.name}`;
    details[`${prefix}.ok`] = check.ok === true;
    details[`${prefix}.status`] = check.status ?? null;
    details[`${prefix}.latencyMs`] = check.latencyMs ?? null;
    details[`${prefix}.errorClass`] = check.errorClass ?? null;
    details[`${prefix}.tlsDaysToExpiry`] = check.tlsDaysToExpiry ?? null;
    details[`${prefix}.lastCheckAt`] = check.at;
    details[`${prefix}.refreshed`] = refreshed;
    problems.push(...targetProblems(target, check, recorded, now.getTime()));
    if (latestDataAt === null || check.at > latestDataAt) latestDataAt = check.at;
  });
  return {
    contractVersion: CONTRACT_VERSION,
    ok: problems.length === 0,
    checkedAt: now.toISOString(),
    credential: credentialOf(results.map((result) => result.check), now.getTime()),
    coverage: { from: null, to: null },
    latestDataAt,
    details,
    problems,
  };
}

function pointFor(day, metric) {
  const known = day.rollup !== null;
  return {
    from: day.from,
    to: day.to,
    value: known ? day.rollup[metric.field] : null,
    completeness: known && day.rollup[metric.field] !== null ? (day.partial ? "partial" : "complete") : "unknown",
  };
}

function seriesKey(series) {
  return `${series.dimensions.project}|${series.dimensions.target}|${series.metric}`;
}

async function sampleTargets({ service, config }) {
  const outcomes = config.targets.map(() => null);
  const work = Promise.all(
    config.targets.map(async (target, index) => {
      const label = `${target.name}/${target.project}`;
      try {
        const { recorded } = await service.ensureFresh(target);
        outcomes[index] = recorded ? null : `${label}: fresh check could not be stored in the state directory`;
      } catch {
        outcomes[index] = `${label}: fresh check could not be taken, reported from stored checks only`;
      }
    })
  );
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(true), config.timeoutMs + SAMPLE_GRACE_MS);
  });
  const timedOut = await Promise.race([work.then(() => false), deadline]);
  clearTimeout(timer);
  const notes = outcomes.filter((note) => note !== null);
  if (timedOut) notes.push("fresh checks did not finish in time, reported from stored checks only");
  return notes;
}

export async function collectSourceSnapshot({ service, config }, { from, to }, now = new Date()) {
  const range = parseRange(from, to);
  const series = [];
  const notes = await sampleTargets({ service, config });
  for (const target of config.targets) {
    const days = await service.dailyRollups(target, range.from, range.to);
    if (days.every((day) => day.rollup === null)) {
      notes.push(`${target.name}/${target.project}: no stored checks in the requested range, reported as unknown`);
    }
    for (const metric of METRICS) {
      series.push({
        metric: metric.metric,
        unit: metric.unit,
        dimensions: { project: target.project, target: target.name },
        points: days.map((day) => pointFor(day, metric)),
      });
    }
  }
  notes.push(SAMPLING_NOTE);
  series.sort((a, b) => {
    const keyA = seriesKey(a);
    const keyB = seriesKey(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  const period = {
    from: new Date(zonedMidnight(range.from, config.timezone)).toISOString(),
    to: new Date(zonedMidnight(addDays(range.to, 1), config.timezone)).toISOString(),
  };
  const revision = createHash("sha256").update(JSON.stringify({ period, series })).digest("hex");
  return {
    contractVersion: CONTRACT_VERSION,
    revision,
    period,
    generatedAt: now.toISOString(),
    series,
    rawRef: null,
    notes,
  };
}
