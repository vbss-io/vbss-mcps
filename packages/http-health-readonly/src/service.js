import { rollupDay, summarizeCheck } from "./history.js";
import { daysBetween, localDay, publicUrl, zonedMidnight, addDays } from "./util.js";

export const STALE_AFTER_MS = 10 * 60000;

export function createService({ config, probe, history, now = () => new Date() }) {
  function resolveTarget(name) {
    const target = config.targets.find((item) => item.name === name);
    if (!target) {
      throw new Error(`Target "${name}" is not configured. Configured: ${config.targets.map((item) => item.name).join(", ")}`);
    }
    return target;
  }

  function listTargets() {
    return config.targets.map((target) => ({
      name: target.name,
      url: publicUrl(target.url),
      project: target.project,
      expectStatus: target.expectStatus,
      expectBodyRegex: target.bodyRegexSource,
    }));
  }

  async function runCheck(target) {
    const at = now().toISOString();
    const result = await probe(target, { timeoutMs: config.timeoutMs });
    const check = { target: target.name, project: target.project, at, ...result };
    try {
      await history.record(check);
      return { check, recorded: true };
    } catch {
      return { check, recorded: false };
    }
  }

  async function checkNow(name) {
    const targets = name === undefined ? config.targets : [resolveTarget(name)];
    return Promise.all(targets.map(runCheck));
  }

  async function ensureFresh(target) {
    const last = await history.lastCheck(target.name);
    if (last !== null && now().getTime() - Date.parse(last.at) < STALE_AFTER_MS) {
      return { check: last, recorded: true, refreshed: false };
    }
    return { ...(await runCheck(target)), refreshed: true };
  }

  function dayBounds(day) {
    return {
      from: new Date(zonedMidnight(day, config.timezone)).toISOString(),
      to: new Date(zonedMidnight(addDays(day, 1), config.timezone)).toISOString(),
    };
  }

  async function dailyRollups(target, fromDay, toDay) {
    const start = zonedMidnight(fromDay, config.timezone);
    const end = zonedMidnight(addDays(toDay, 1), config.timezone);
    const checks = await history.readRange(target.name, start, end);
    const groups = history.byLocalDay(checks);
    const today = localDay(now(), config.timezone);
    return daysBetween(fromDay, toDay).map((day) => {
      const dayChecks = groups.get(day) ?? [];
      return {
        day,
        ...dayBounds(day),
        partial: day >= today,
        rollup: dayChecks.length > 0 ? rollupDay(dayChecks) : null,
      };
    });
  }

  async function historyOf(name, range, limit) {
    const target = resolveTarget(name);
    const start = zonedMidnight(range.from, config.timezone);
    const end = zonedMidnight(addDays(range.to, 1), config.timezone);
    const checks = await history.readRange(target.name, start, end);
    const days = await dailyRollups(target, range.from, range.to);
    return {
      target: target.name,
      project: target.project,
      from: range.from,
      to: range.to,
      timezone: config.timezone,
      totalChecks: checks.length,
      returnedChecks: Math.min(limit, checks.length),
      days: days.map(({ day, partial, rollup }) => ({ day, partial, ...(rollup ?? { checks: null }) })),
      checks: checks.slice(-limit).map(summarizeCheck),
    };
  }

  return { listTargets, checkNow, ensureFresh, dailyRollups, historyOf, resolveTarget };
}
