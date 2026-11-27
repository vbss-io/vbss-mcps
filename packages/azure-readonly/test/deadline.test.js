import { test } from "node:test";
import assert from "node:assert/strict";
import { cachingCredential } from "../src/client-manager.js";
import { createBudget, createPacing } from "../src/cost-gate.js";
import { classifyError } from "../src/errors.js";
import {
  combineSignals,
  createCallScope,
  createLimiter,
  currentScope,
  mapLimit,
  raceAbort,
  scopedCall,
  TimeBudgetError,
} from "../src/deadline.js";
import { createRestClient } from "../src/rest.js";

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

test("the limiter runs at most `limit` tasks at once and keeps order", async () => {
  const limiter = createLimiter(2);
  const order = [];
  const task = (name) => () =>
    (async () => {
      order.push(`start ${name}`);
      await tick(10);
      order.push(`end ${name}`);
      return name;
    })();
  const results = await Promise.all(["a", "b", "c", "d"].map((name) => limiter.run(task(name))));
  assert.deepEqual(results, ["a", "b", "c", "d"]);
  assert.equal(limiter.peak, 2);
  assert.equal(limiter.active, 0);
  assert.deepEqual(order.slice(0, 2), ["start a", "start b"]);
});

test("the limiter releases the slot when a task throws or is synchronous", async () => {
  const limiter = createLimiter(1);
  await assert.rejects(() => limiter.run(() => Promise.reject(new Error("x"))), /x/);
  await assert.rejects(() => limiter.run(() => { throw new Error("sync"); }), /sync/);
  assert.equal(await limiter.run(() => 7), 7);
  assert.equal(limiter.active, 0);
});

test("the limiter rejects queued and new tasks once the signal aborted", async () => {
  const controller = new AbortController();
  const limiter = createLimiter(1);
  const first = limiter.run(() => tick(30), controller.signal);
  const queued = limiter.run(() => "never", controller.signal);
  controller.abort();
  await assert.rejects(queued, TimeBudgetError);
  await first;
  await assert.rejects(() => limiter.run(() => "never", controller.signal), { name: "TimeBudgetError" });
  assert.equal(limiter.active, 0);
});

test("the limiter rejects every queued task when the signal aborts", async () => {
  const controller = new AbortController();
  const limiter = createLimiter(1);
  const first = limiter.run(() => tick(30), controller.signal);
  const queued = [limiter.run(() => "never", controller.signal), limiter.run(() => "never", controller.signal), limiter.run(() => "never", controller.signal)];
  controller.abort();
  const settled = await Promise.race([Promise.allSettled(queued), tick(500).then(() => "hung")]);
  assert.notEqual(settled, "hung");
  assert.deepEqual(settled.map((result) => result.reason?.name), ["TimeBudgetError", "TimeBudgetError", "TimeBudgetError"]);
  await first;
  assert.equal(limiter.active, 0);
});

test("raceAbort handles the late rejection of a promise raced against an aborted signal", async () => {
  const unhandled = [];
  const listener = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    const controller = new AbortController();
    controller.abort();
    const late = new Promise((_resolve, reject) => setTimeout(() => reject(new Error("late")), 5));
    await assert.rejects(() => raceAbort(late, controller.signal), TimeBudgetError);
    await tick(30);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", listener);
  }
});

test("raceAbort passes values through, rejects on abort and ignores a missing signal", async () => {
  assert.equal(await raceAbort(Promise.resolve(1)), 1);
  const controller = new AbortController();
  assert.equal(await raceAbort(Promise.resolve(2), controller.signal), 2);
  const hung = raceAbort(new Promise(() => {}), controller.signal);
  controller.abort();
  await assert.rejects(hung, TimeBudgetError);
  await assert.rejects(() => raceAbort(new Promise(() => {}), controller.signal), TimeBudgetError);
  await assert.rejects(() => raceAbort(Promise.reject(new Error("inner")), new AbortController().signal), /inner/);
});

test("mapLimit keeps the order of results and the concurrency bound", async () => {
  let active = 0;
  let peak = 0;
  const results = await mapLimit([1, 2, 3, 4, 5], 2, async (value) => {
    active += 1;
    peak = Math.max(peak, active);
    await tick(5);
    active -= 1;
    return value * 2;
  });
  assert.deepEqual(results, [2, 4, 6, 8, 10]);
  assert.equal(peak, 2);
  assert.deepEqual(await mapLimit([], 3, async () => 1), []);
});

test("the call scope expires once, aborts its signal and exposes the remaining budget", async () => {
  const scope = createCallScope({ budgetMs: 40 });
  assert.equal(currentScope(), null);
  assert.equal(scope.run(() => currentScope()), scope);
  assert.ok(scope.remainingMs() <= 40);
  assert.equal(scope.expired, false);
  await scope.expiredPromise;
  assert.equal(scope.expired, true);
  assert.equal(scope.signal.aborted, true);
  assert.equal(scope.remainingMs(), 0);
  scope.dispose();
  scope.dispose();
});

test("disposing a scope cancels its timer", async () => {
  const scope = createCallScope({ budgetMs: 30 });
  scope.dispose();
  await tick(60);
  assert.equal(scope.expired, false);
});

test("scopedCall and combineSignals without a scope pass straight through", async () => {
  assert.equal(await scopedCall((signal) => signal), null);
  assert.equal(combineSignals(undefined, undefined), undefined);
  const controller = new AbortController();
  assert.equal(combineSignals(controller.signal, undefined), controller.signal);
  assert.equal(combineSignals(undefined, controller.signal), controller.signal);
  const other = new AbortController();
  const both = combineSignals(controller.signal, other.signal);
  assert.equal(both.aborted, false);
  other.abort();
  assert.equal(both.aborted, true);
});

test("the REST client sends the scope signal and goes through the scope limiter", async () => {
  const seen = [];
  const fetchImpl = async (_url, init) => {
    seen.push(init.signal);
    return { status: 200, headers: { get: () => null }, text: async () => "{}" };
  };
  const rest = createRestClient({ credential: { getToken: async () => ({ token: "t" }) }, fetchImpl });
  await rest.get("https://management.azure.com/subscriptions/x?api-version=1");
  assert.equal(seen[0], undefined);
  const scope = createCallScope({ budgetMs: 5000 });
  try {
    await scope.run(() => rest.get("https://management.azure.com/subscriptions/x?api-version=1"));
    assert.equal(seen[1], scope.signal);
    assert.equal(scope.limiter.peak, 1);
  } finally {
    scope.dispose();
  }
});

test("the REST client aborts an in-flight request when the scope expires", async () => {
  const fetchImpl = (_url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  const rest = createRestClient({ credential: { getToken: async () => ({ token: "t" }) }, fetchImpl });
  const scope = createCallScope({ budgetMs: 30 });
  try {
    await assert.rejects(() => scope.run(() => rest.get("https://management.azure.com/subscriptions/x?api-version=1")), { errorClass: "network error" });
    assert.equal(scope.expired, true);
  } finally {
    scope.dispose();
  }
});

test("the budget never sleeps past the remaining time of the call", async () => {
  const slept = [];
  const pacing = createPacing({ now: () => 0, sleep: async (ms) => slept.push(ms) });
  const budget = createBudget(pacing);
  await budget.sleep(10);
  const scope = createCallScope({ budgetMs: 200 });
  try {
    await scope.run(async () => {
      await budget.sleep(100);
      await assert.rejects(() => budget.sleep(60000), { message: "throttled", statusCode: 429 });
    });
    assert.deepEqual(slept, [10, 100]);
  } finally {
    scope.dispose();
  }
});

test("a sleeping budget wakes up when the call expires", async () => {
  const pacing = createPacing({ sleep: () => new Promise((resolve) => setTimeout(resolve, 5000).unref()) });
  const budget = createBudget(pacing);
  const scope = createCallScope({ budgetMs: 60 });
  try {
    const started = Date.now();
    await assert.rejects(() => scope.run(() => budget.sleep(50)), { name: "TimeBudgetError" });
    assert.ok(Date.now() - started < 1000);
  } finally {
    scope.dispose();
  }
});

test("an aborted call is classified as time budget exhausted", () => {
  assert.equal(classifyError(new TimeBudgetError()), "time budget exhausted");
});

test("the caching credential fetches once for concurrent calls and until the token nears expiry", async () => {
  let calls = 0;
  let clock = 1000;
  const inner = {
    marker: "kept",
    getToken: async () => {
      calls += 1;
      await tick(5);
      return { token: `t${calls}`, expiresOnTimestamp: clock + 600000 };
    },
  };
  const credential = cachingCredential(inner, { now: () => clock });
  assert.equal(credential, inner);
  const [a, b] = await Promise.all([credential.getToken("scope"), credential.getToken(["scope"])]);
  assert.equal(a.token, "t1");
  assert.equal(b.token, "t1");
  assert.equal((await credential.getToken("scope")).token, "t1");
  assert.equal(calls, 1);
  assert.equal((await credential.getToken("other")).token, "t2");
  clock += 500000;
  assert.equal((await credential.getToken("scope")).token, "t3");
  assert.equal(calls, 3);
});

test("the caching credential does not cache failures or tokens without an expiry", async () => {
  let calls = 0;
  const inner = {
    getToken: async () => {
      calls += 1;
      if (calls === 1) throw new Error("az failed");
      return { token: "ok" };
    },
  };
  const credential = cachingCredential(inner);
  await assert.rejects(() => credential.getToken("s"), /az failed/);
  assert.equal((await credential.getToken("s")).token, "ok");
  assert.equal((await credential.getToken("s")).token, "ok");
  assert.equal(calls, 3);
});

test("the caching credential stops waiting for a token when the call expires", async () => {
  const credential = cachingCredential({ getToken: () => new Promise(() => {}) });
  const scope = createCallScope({ budgetMs: 40 });
  try {
    await assert.rejects(() => scope.run(() => credential.getToken("s")), { name: "TimeBudgetError" });
  } finally {
    scope.dispose();
  }
});
