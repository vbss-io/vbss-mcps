import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCallScope,
  createLimiter,
  currentScope,
  fitsBudget,
  isBudgetError,
  pause,
  raceAbort,
  scopedCall,
  TimeBudgetError,
} from "../src/deadline.js";
import { defaultSleep, fetchWithRetry, readText } from "../src/http.js";
import { BUDGET_CLASS, errorClass } from "../src/util.js";
import { SCOPE } from "../src/config.js";
import { createTokenProvider } from "../src/google-auth.js";
import { createEnv, jsonResponse, serviceAccountText, TEST_TOKEN } from "./helpers.js";

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const neverSettles = () => new Promise(() => {});

function hangUntilAborted(signal) {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

test("the limiter runs at most `limit` tasks at once and keeps order", async () => {
  const limiter = createLimiter(2);
  const order = [];
  const task = (name) => async () => {
    order.push(`start ${name}`);
    await tick(10);
    order.push(`end ${name}`);
    return name;
  };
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

test("the limiter rejects every queued task at once when the signal aborts, and refuses new ones", async () => {
  const controller = new AbortController();
  const limiter = createLimiter(1);
  const first = limiter.run(() => tick(30), controller.signal);
  const queued = [limiter.run(() => "never", controller.signal), limiter.run(() => "never", controller.signal), limiter.run(() => "never", controller.signal)];
  controller.abort();
  const results = await Promise.allSettled(queued);
  assert.deepEqual(results.map((result) => result.reason?.name), ["TimeBudgetError", "TimeBudgetError", "TimeBudgetError"]);
  await first;
  await assert.rejects(() => limiter.run(() => "never", controller.signal), { name: "TimeBudgetError" });
  assert.equal(limiter.active, 0);
});

test("raceAbort passes values through, rejects on abort and ignores a missing signal", async () => {
  assert.equal(await raceAbort(Promise.resolve(1)), 1);
  const controller = new AbortController();
  assert.equal(await raceAbort(Promise.resolve(2), controller.signal), 2);
  const hung = raceAbort(neverSettles(), controller.signal);
  controller.abort();
  await assert.rejects(hung, TimeBudgetError);
  await assert.rejects(() => raceAbort(neverSettles(), controller.signal), TimeBudgetError);
  await assert.rejects(() => raceAbort(Promise.reject(new Error("inner")), new AbortController().signal), /inner/);
  await assert.rejects(() => raceAbort(Promise.reject(new Error("late")), controller.signal), TimeBudgetError);
  await tick(5);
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

test("scopedCall, fitsBudget and pause without a scope pass straight through", async () => {
  assert.equal(await scopedCall((signal) => signal), null);
  assert.equal(fitsBudget(10 ** 9), true);
  const slept = [];
  await pause(async (ms) => slept.push(ms), 5);
  assert.deepEqual(slept, [5]);
});

test("fitsBudget and pause follow the remaining time of the scope", async () => {
  const scope = createCallScope({ budgetMs: 200 });
  try {
    await scope.run(async () => {
      assert.equal(fitsBudget(50), true);
      assert.equal(fitsBudget(5000), false);
      await assert.rejects(() => pause(() => neverSettles(), 5000), TimeBudgetError);
    });
  } finally {
    scope.dispose();
  }
});

test("defaultSleep resolves on abort and clears its timer", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const sleeping = defaultSleep(60000, controller.signal);
  controller.abort();
  await sleeping;
  assert.ok(Date.now() - started < 1000);
  await defaultSleep(5, new AbortController().signal);
  await defaultSleep(5);
});

test("an aborted call is classified as time budget exhausted", () => {
  assert.equal(errorClass(new TimeBudgetError(), "searchAnalytics"), BUDGET_CLASS);
  assert.equal(BUDGET_CLASS, "time budget exhausted");
  assert.equal(isBudgetError(new TimeBudgetError()), true);
  assert.equal(isBudgetError(new Error("x")), false);
  assert.equal(isBudgetError(null), false);
});

test("fetchWithRetry sends the scope signal, goes through the limiter and sends nothing extra without a scope", async () => {
  const seen = [];
  const fetchImpl = async (_url, init) => {
    seen.push(init.signal);
    return jsonResponse(200, {});
  };
  await fetchWithRetry(fetchImpl, "https://x.test/", { method: "GET" });
  assert.equal(seen[0], undefined);
  const scope = createCallScope({ budgetMs: 60 });
  try {
    await scope.run(() => fetchWithRetry(fetchImpl, "https://x.test/", { method: "GET" }));
    assert.equal(scope.limiter.peak, 1);
    assert.equal(seen[1], scope.signal);
  } finally {
    scope.dispose();
  }
});

test("fetchWithRetry aborts an in-flight request when the scope expires", async () => {
  const fetchImpl = (_url, init) => hangUntilAborted(init.signal);
  const scope = createCallScope({ budgetMs: 40 });
  try {
    await assert.rejects(() => scope.run(() => fetchWithRetry(fetchImpl, "https://x.test/", { method: "GET" })), TimeBudgetError);
  } finally {
    scope.dispose();
  }
});

test("fetchWithRetry returns at the deadline even when fetch ignores the signal", async () => {
  const scope = createCallScope({ budgetMs: 40 });
  try {
    const started = Date.now();
    await assert.rejects(() => scope.run(() => fetchWithRetry(neverSettles, "https://x.test/", { method: "GET" })), TimeBudgetError);
    assert.ok(Date.now() - started < 1000);
  } finally {
    scope.dispose();
  }
});

test("fetchWithRetry keeps a real fetch failure that is not caused by the deadline", async () => {
  const scope = createCallScope({ budgetMs: 5000 });
  try {
    await assert.rejects(() => scope.run(() => fetchWithRetry(async () => { throw new Error("socket closed"); }, "https://x.test/", { method: "GET" })), /socket closed/);
  } finally {
    scope.dispose();
  }
});

test("a Retry-After longer than the remaining time returns the response without sleeping", async () => {
  const sleeps = [];
  const fetchImpl = async () => jsonResponse(429, { error: { message: "leaked" } }, { "retry-after": "50" });
  const scope = createCallScope({ budgetMs: 600 });
  try {
    const response = await scope.run(() => fetchWithRetry(fetchImpl, "https://x.test/", { method: "GET" }, { sleep: async (ms) => sleeps.push(ms) }));
    assert.equal(response.status, 429);
    assert.deepEqual(sleeps, []);
  } finally {
    scope.dispose();
  }
});

test("backoff without Retry-After stops sleeping once it no longer fits the remaining time", async () => {
  const sleeps = [];
  const fetchImpl = async () => jsonResponse(503, {});
  const scope = createCallScope({ budgetMs: 1500 });
  try {
    const response = await scope.run(() => fetchWithRetry(fetchImpl, "https://x.test/", { method: "GET" }, { sleep: async (ms) => sleeps.push(ms) }));
    assert.equal(response.status, 503);
    assert.deepEqual(sleeps, [1000]);
  } finally {
    scope.dispose();
  }
});

test("a sleeping retry wakes up when the call expires", async () => {
  const fetchImpl = async () => jsonResponse(503, {});
  const scope = createCallScope({ budgetMs: 1500 });
  try {
    const started = Date.now();
    await assert.rejects(() => scope.run(() => fetchWithRetry(fetchImpl, "https://x.test/", { method: "GET" }, { sleep: () => neverSettles() })), TimeBudgetError);
    assert.ok(Date.now() - started < 3000);
  } finally {
    scope.dispose();
  }
});

test("readText returns the body, and stops waiting for it when the call expires", async () => {
  assert.equal(await readText({ text: async () => "body" }), "body");
  await assert.rejects(() => readText({ text: async () => { throw new Error("broken body"); } }), /broken body/);
  const scope = createCallScope({ budgetMs: 40 });
  try {
    await assert.rejects(() => scope.run(() => readText({ text: neverSettles })), TimeBudgetError);
    await assert.rejects(() => scope.run(() => readText({ text: async () => { throw new Error("late"); } })), TimeBudgetError);
  } finally {
    scope.dispose();
  }
});

test("the client turns a deadline into the budget class, not a network error", async () => {
  const env = createEnv({ api: () => neverSettles() });
  const scope = createCallScope({ budgetMs: 60 });
  try {
    const failure = await scope.run(() => env.client.request("GET", "https://www.googleapis.com/webmasters/v3/sites")).catch((error) => error);
    assert.equal(failure.name, "TimeBudgetError");
    assert.equal(errorClass(failure, "sites"), BUDGET_CLASS);
  } finally {
    scope.dispose();
  }
});

test("a caller that hits its deadline stops waiting for the shared token fetch, which keeps its own timeout", async () => {
  let hang = true;
  let aborted = 0;
  const fetchImpl = async (_url, init) => {
    if (!hang) return jsonResponse(200, { access_token: TEST_TOKEN, expires_in: 3600 });
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener(
        "abort",
        () => {
          aborted += 1;
          reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
        },
        { once: true }
      );
    });
  };
  const auth = createTokenProvider({ credentialsPath: "/fake/service-account.json", scope: SCOPE, fetchImpl, timeoutMs: 150, readFile: () => serviceAccountText() });
  const scope = createCallScope({ budgetMs: 40 });
  try {
    const failure = await scope.run(() => auth.getToken()).catch((error) => error);
    assert.equal(failure.name, "TimeBudgetError");
  } finally {
    scope.dispose();
  }
  assert.equal(aborted, 0);
  const [shared] = await Promise.all([auth.getToken().catch((error) => error), tick(250)]);
  assert.equal(shared.name, "GoogleAuthError");
  assert.equal(aborted, 1);
  hang = false;
  assert.equal(await auth.getToken(), TEST_TOKEN);
});

test("a token exchange with a hung body is abandoned at the deadline", async () => {
  const auth = createTokenProvider({
    credentialsPath: "/fake/service-account.json",
    scope: SCOPE,
    fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers(), text: neverSettles }),
    readFile: () => serviceAccountText(),
  });
  const scope = createCallScope({ budgetMs: 60 });
  try {
    await assert.rejects(() => scope.run(() => auth.getToken()), TimeBudgetError);
  } finally {
    scope.dispose();
  }
});
