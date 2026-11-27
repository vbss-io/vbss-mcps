import { AsyncLocalStorage } from "node:async_hooks";

export const SNAPSHOT_BUDGET_MS = 90000;
export const HEALTH_BUDGET_MS = 30000;
export const MAX_CONCURRENCY = 4;

const storage = new AsyncLocalStorage();

export class TimeBudgetError extends Error {
  constructor() {
    super("time budget exhausted");
    this.name = "TimeBudgetError";
  }
}

export function currentScope() {
  return storage.getStore() ?? null;
}

export function createLimiter(limit) {
  const waiting = [];
  const limiter = { active: 0, peak: 0, limit };
  function release() {
    limiter.active -= 1;
    const next = waiting.shift();
    if (next) next();
  }
  limiter.run = (fn, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new TimeBudgetError());
      const start = () => {
        limiter.active += 1;
        limiter.peak = Math.max(limiter.peak, limiter.active);
        Promise.resolve()
          .then(fn)
          .then(
            (value) => {
              release();
              resolve(value);
            },
            (error) => {
              release();
              reject(error);
            }
          );
      };
      if (limiter.active < limit) return start();
      const entry = () => {
        signal?.removeEventListener("abort", onAbort);
        start();
      };
      const onAbort = () => {
        const index = waiting.indexOf(entry);
        if (index !== -1) waiting.splice(index, 1);
        reject(new TimeBudgetError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiting.push(entry);
    });
  return limiter;
}

export function raceAbort(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => {});
      return reject(new TimeBudgetError());
    }
    const onAbort = () => reject(new TimeBudgetError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function createCallScope({ budgetMs, concurrency = MAX_CONCURRENCY, clock = Date.now } = {}) {
  const controller = new AbortController();
  const startedAt = clock();
  let timer = null;
  let expire;
  const expiredPromise = new Promise((resolve) => {
    expire = resolve;
  });
  const scope = {
    signal: controller.signal,
    limiter: createLimiter(concurrency),
    expired: false,
    expiredPromise,
    remainingMs: () => Math.max(0, budgetMs - (clock() - startedAt)),
    run: (fn) => storage.run(scope, fn),
    dispose: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
  timer = setTimeout(() => {
    scope.expired = true;
    controller.abort();
    expire();
  }, budgetMs);
  return scope;
}

export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function scopedCall(call) {
  const scope = currentScope();
  if (scope === null) return call(null);
  return scope.limiter.run(() => call(scope.signal), scope.signal);
}

export function combineSignals(existing, signal) {
  if (!signal) return existing;
  return existing ? AbortSignal.any([existing, signal]) : signal;
}
