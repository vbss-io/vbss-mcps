import { randomBytes } from "node:crypto";
import { addDays, daysBetween, localDay, utcDay } from "./util.js";

export const MAX_HISTORY_DAYS = 400;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FILE_PATTERN = /\.json$/;
const COLLISION_ATTEMPTS = 5;
const MAX_LOOKBACK_DAYS = 1;

function percentile(sorted, rank) {
  return sorted[Math.max(0, Math.ceil((rank / 100) * sorted.length) - 1)];
}

function isCheck(value) {
  return value !== null && typeof value === "object" && typeof value.at === "string" && !Number.isNaN(Date.parse(value.at));
}

export function rollupDay(checks) {
  const latencies = checks.filter((check) => typeof check.latencyMs === "number").map((check) => check.latencyMs).sort((a, b) => a - b);
  const expiries = checks.filter((check) => typeof check.tlsDaysToExpiry === "number").map((check) => check.tlsDaysToExpiry);
  const passed = checks.filter((check) => check.ok === true).length;
  return {
    checks: checks.length,
    uptime_pct: Math.round((passed / checks.length) * 10000) / 100,
    latency_p50_ms: latencies.length > 0 ? percentile(latencies, 50) : null,
    latency_p95_ms: latencies.length > 0 ? percentile(latencies, 95) : null,
    failures: checks.length - passed,
    tls_days_to_expiry: expiries.length > 0 ? Math.min(...expiries) : null,
  };
}

export function summarizeCheck(check) {
  return {
    at: check.at,
    status: check.status ?? null,
    latencyMs: check.latencyMs ?? null,
    ok: check.ok === true,
    errorClass: check.errorClass ?? null,
    tlsDaysToExpiry: check.tlsDaysToExpiry ?? null,
  };
}

export function createHistory({ store, timezone, now = () => new Date(), pid = process.pid, random = () => randomBytes(4).toString("hex") }) {
  let initialization = null;
  let pruned = false;

  function init() {
    initialization ??= store.ensureRoot().catch((error) => {
      initialization = null;
      throw error;
    });
    return initialization;
  }

  async function pruneOld() {
    if (pruned) return;
    pruned = true;
    try {
      const cutoff = addDays(utcDay(now()), -MAX_HISTORY_DAYS);
      for (const name of await store.list("checks")) {
        for (const day of await store.list(`checks/${name}`)) {
          if (DAY_PATTERN.test(day) && day < cutoff) await store.removeTree(`checks/${name}/${day}`);
        }
      }
    } catch {
      return;
    }
  }

  async function record(entry) {
    await init();
    const stamp = entry.at.replace(/:/g, "-");
    const day = entry.at.slice(0, 10);
    const content = JSON.stringify(entry);
    for (let attempt = 1; attempt <= COLLISION_ATTEMPTS; attempt++) {
      const name = `${stamp}-${pid}-${random()}.json`;
      if (await store.createExclusive(`checks/${entry.target}/${day}/${name}`, content)) {
        await pruneOld();
        return;
      }
    }
    throw new Error("could not store the check result: file name collisions");
  }

  async function readDay(target, day) {
    const names = (await store.list(`checks/${target}/${day}`)).filter((name) => FILE_PATTERN.test(name)).sort();
    const checks = [];
    for (const name of names) {
      const stored = await store.readJson(`checks/${target}/${day}/${name}`);
      if (isCheck(stored)) checks.push(stored);
    }
    return checks;
  }

  async function readRange(target, startMs, endMs) {
    await init();
    const checks = [];
    for (const day of daysBetween(utcDay(new Date(startMs)), utcDay(new Date(endMs - 1)))) {
      for (const check of await readDay(target, day)) {
        const at = Date.parse(check.at);
        if (at >= startMs && at < endMs) checks.push(check);
      }
    }
    return checks.sort((a, b) => a.at.localeCompare(b.at));
  }

  async function lastCheck(target) {
    await init();
    const today = utcDay(now());
    for (const day of [today, addDays(today, -MAX_LOOKBACK_DAYS)]) {
      const checks = await readDay(target, day);
      if (checks.length > 0) return checks.sort((a, b) => a.at.localeCompare(b.at)).at(-1);
    }
    return null;
  }

  function byLocalDay(checks) {
    const groups = new Map();
    for (const check of checks) {
      const day = localDay(new Date(check.at), timezone);
      groups.set(day, [...(groups.get(day) ?? []), check]);
    }
    return groups;
  }

  return { init, record, readRange, lastCheck, byLocalDay };
}
