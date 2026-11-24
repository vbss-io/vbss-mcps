import { currentScope, raceAbort } from "./deadline.js";
import { AzureRestError } from "./errors.js";

export const QPU_LIMIT = 12;
export const WINDOW_MS = 10000;
export const MAX_SLEEP_MS = 90000;
export const SOFT_BUDGET_QPU = 12;
export const MAX_ATTEMPTS = 3;
export const LAG_FINAL_DAYS = 3;

const DEFAULT_BACKOFF_MS = 5000;

export function monthsSpanned(fromDate, toDate) {
  const months =
    (toDate.getUTCFullYear() - fromDate.getUTCFullYear()) * 12 + toDate.getUTCMonth() - fromDate.getUTCMonth() + 1;
  return Math.max(1, months);
}

export function createPacing({ now = () => Date.now(), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  return {
    now,
    sleep,
    buckets: new Map(),
    richSupport: new Map(),
    forecastEmpty: new Set(),
    finalTotals: new Map(),
    tenants: new Map(),
  };
}

export function createBudget(pacing, maxSleepMs = MAX_SLEEP_MS) {
  const budget = {
    slept: 0,
    async sleep(ms) {
      const scope = currentScope();
      if (budget.slept + ms > maxSleepMs || (scope !== null && ms > scope.remainingMs())) {
        throw new AzureRestError("throttled", 429);
      }
      budget.slept += ms;
      await raceAbort(pacing.sleep(ms), scope?.signal);
    },
  };
  return budget;
}

function isRetryable(error) {
  const status = error?.statusCode ?? error?.status;
  return status === 429 || (typeof status === "number" && status >= 500) || /Too many requests/i.test(error?.message ?? "");
}

function retryAfterOf(error) {
  if (typeof error?.retryAfterMs === "number") return error.retryAfterMs;
  const headers = error?.response?.headers;
  const seconds = Number(typeof headers?.get === "function" ? headers.get("retry-after") : undefined);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

async function attempts(budget, fn, before) {
  for (let attempt = 0; ; attempt++) {
    await before();
    try {
      return await fn();
    } catch (error) {
      if (!isRetryable(error) || attempt + 1 >= MAX_ATTEMPTS) throw error;
      await budget.sleep(retryAfterOf(error) ?? (attempt + 1) * DEFAULT_BACKOFF_MS);
    }
  }
}

export function createGate(pacing, tenantKey, budget) {
  if (!pacing.buckets.has(tenantKey)) pacing.buckets.set(tenantKey, []);
  const events = pacing.buckets.get(tenantKey);
  const gate = {
    spent: 0,
    budget,
    async acquire(qpu) {
      const need = Math.min(Math.max(1, qpu), QPU_LIMIT);
      for (;;) {
        const now = pacing.now();
        while (events.length > 0 && events[0].at <= now - WINDOW_MS) events.shift();
        const used = events.reduce((sum, event) => sum + event.qpu, 0);
        if (used + need <= QPU_LIMIT) {
          events.push({ at: now, qpu: need });
          gate.spent += qpu;
          return;
        }
        await budget.sleep(Math.max(1, events[0].at + WINDOW_MS - now));
      }
    },
    async run(qpu, fn) {
      return attempts(budget, fn, () => gate.acquire(qpu));
    },
    async once(qpu, fn) {
      await gate.acquire(qpu);
      return fn();
    },
    async retry(fn) {
      return attempts(budget, fn, async () => {});
    },
  };
  return gate;
}

export function isFinalRange(untilKey, todayKey) {
  const limit = new Date(`${todayKey}T00:00:00Z`);
  limit.setUTCDate(limit.getUTCDate() - LAG_FINAL_DAYS);
  return untilKey <= limit.toISOString().slice(0, 10);
}
