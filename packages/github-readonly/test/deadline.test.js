import assert from "node:assert/strict";
import { test } from "node:test";
import { createClient } from "../src/client.js";
import {
  combineSignals,
  createCallScope,
  createLimiter,
  currentScope,
  raceAbort,
  scopedCall,
  TimeBudgetError,
} from "../src/deadline.js";
import { BUDGET_CLASS, defaultSleep, errorClass } from "../src/util.js";
import { githubFail, json, TOKEN } from "./helpers.js";

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function neverSettles() {
  return new Promise(() => {});
}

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

test("defaultSleep resolves on abort and clears its timer", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const sleeping = defaultSleep(60000, controller.signal);
  controller.abort();
  await sleeping;
  assert.ok(Date.now() - started < 1000);
  await defaultSleep(5, new AbortController().signal);
});

test("an aborted call is classified as time budget exhausted", () => {
  assert.equal(errorClass(new TimeBudgetError()), BUDGET_CLASS);
  assert.equal(BUDGET_CLASS, "time budget exhausted");
});

function clientWith(fetchImpl, extra = {}) {
  const sleeps = [];
  const client = createClient({
    token: TOKEN,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...extra,
  });
  return { client, sleeps };
}

test("the client sends the scope signal and goes through the scope limiter", async () => {
  const seen = [];
  const fetchImpl = async (_url, init) => {
    seen.push(init.signal);
    return json({ ok: true });
  };
  const { client } = clientWith(fetchImpl);
  await client.get("/user");
  assert.equal(seen[0].aborted, false);
  const scope = createCallScope({ budgetMs: 60 });
  try {
    await scope.run(() => client.get("/user"));
    assert.equal(scope.limiter.peak, 1);
    assert.equal(seen[1].aborted, false);
    await scope.expiredPromise;
    assert.equal(seen[1].aborted, true);
    assert.equal(seen[0].aborted, false);
  } finally {
    scope.dispose();
  }
});

test("the client limits in-flight requests to the scope limit and keeps them overlapping", async () => {
  let active = 0;
  let peak = 0;
  const fetchImpl = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await tick(10);
    active -= 1;
    return json({ ok: true });
  };
  const { client } = clientWith(fetchImpl);
  const scope = createCallScope({ budgetMs: 5000, concurrency: 3 });
  try {
    await scope.run(() => Promise.all(Array.from({ length: 9 }, (_, index) => client.get(`/user/${index}`))));
  } finally {
    scope.dispose();
  }
  assert.equal(peak, 3);
  assert.equal(active, 0);
});

test("the client aborts an in-flight request when the scope expires", async () => {
  let abortedByScope = 0;
  const fetchImpl = async (_url, init) => {
    try {
      await hangUntilAborted(init.signal);
    } catch (error) {
      abortedByScope += 1;
      throw error;
    }
  };
  const { client } = clientWith(fetchImpl);
  const scope = createCallScope({ budgetMs: 40 });
  try {
    await assert.rejects(() => scope.run(() => client.get("/user")), { name: "TimeBudgetError" });
    assert.equal(abortedByScope, 1);
    assert.equal(scope.expired, true);
  } finally {
    scope.dispose();
  }
});

test("the client returns at the deadline even when fetch or the body reader ignore the signal", async () => {
  const hungFetch = clientWith(neverSettles).client;
  const hungBody = clientWith(async () => ({ ok: true, status: 200, headers: new Headers(), text: neverSettles })).client;
  for (const client of [hungFetch, hungBody]) {
    const scope = createCallScope({ budgetMs: 40 });
    try {
      const started = Date.now();
      await assert.rejects(() => scope.run(() => client.get("/user")), { name: "TimeBudgetError" });
      assert.ok(Date.now() - started < 1000);
    } finally {
      scope.dispose();
    }
  }
});

test("a request queued behind a full limiter is rejected at the deadline without being sent", async () => {
  let sent = 0;
  const fetchImpl = async (_url, init) => {
    sent += 1;
    return hangUntilAborted(init.signal);
  };
  const { client } = clientWith(fetchImpl);
  const scope = createCallScope({ budgetMs: 40, concurrency: 1 });
  try {
    const results = await scope.run(() => Promise.allSettled([client.get("/a"), client.get("/b"), client.get("/c")]));
    assert.deepEqual(results.map((result) => result.reason?.name), ["TimeBudgetError", "TimeBudgetError", "TimeBudgetError"]);
    assert.equal(sent, 1);
  } finally {
    scope.dispose();
  }
});

test("a Retry-After longer than the remaining time does not sleep and keeps the rate limited class", async () => {
  const { client, sleeps } = clientWith(async () => githubFail(429, "bob@example.com leaked", { "retry-after": "50" }));
  const scope = createCallScope({ budgetMs: 600 });
  try {
    const failure = await scope.run(() => client.get("/user")).catch((error) => error);
    assert.equal(failure.status, 429);
    assert.equal(errorClass(failure), "rate limited");
    assert.deepEqual(sleeps, []);
    assert.equal(client.wasRateLimited(), true);
  } finally {
    scope.dispose();
  }
});

test("a Retry-After inside the remaining time is still honored", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return calls === 1 ? githubFail(429, "slow", { "retry-after": "2" }) : json({ ok: true });
  };
  const { client, sleeps } = clientWith(fetchImpl);
  const scope = createCallScope({ budgetMs: 30000 });
  try {
    const result = await scope.run(() => client.get("/user"));
    assert.deepEqual(result.data, { ok: true });
    assert.deepEqual(sleeps, [2000]);
  } finally {
    scope.dispose();
  }
});

test("server error backoff never sleeps past the remaining time", async () => {
  const { client, sleeps } = clientWith(async () => githubFail(500, "boom"));
  const scope = createCallScope({ budgetMs: 1500 });
  try {
    const failure = await scope.run(() => client.get("/user")).catch((error) => error);
    assert.equal(errorClass(failure), "github error 500");
    assert.deepEqual(sleeps, [1000]);
  } finally {
    scope.dispose();
  }
  const { client: roomy, sleeps: roomySleeps } = clientWith(async () => githubFail(502, "boom"));
  const wide = createCallScope({ budgetMs: 30000 });
  try {
    await wide.run(() => roomy.get("/user")).catch(() => null);
    assert.deepEqual(roomySleeps, [1000, 2000]);
  } finally {
    wide.dispose();
  }
});

test("a sleeping backoff wakes up when the call expires", async () => {
  const fetchImpl = async () => githubFail(500, "boom");
  const client = createClient({ token: TOKEN, fetchImpl, sleep: () => neverSettles() });
  const scope = createCallScope({ budgetMs: 1500 });
  try {
    const started = Date.now();
    await assert.rejects(() => scope.run(() => client.get("/user")), { name: "TimeBudgetError" });
    assert.ok(Date.now() - started < 3000);
  } finally {
    scope.dispose();
  }
});

test("concurrent rate limited requests share one wait and then retry", async () => {
  const seen = new Map();
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    const hits = (seen.get(path) ?? 0) + 1;
    seen.set(path, hits);
    return hits === 1 ? githubFail(429, "slow", { "retry-after": "1" }) : json({ path });
  };
  const sleeps = [];
  const client = createClient({
    token: TOKEN,
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
      await tick(30);
    },
  });
  const scope = createCallScope({ budgetMs: 30000 });
  try {
    const results = await scope.run(() => Promise.all([client.get("/a"), client.get("/b"), client.get("/c")]));
    assert.deepEqual(results.map((result) => result.data.path), ["/a", "/b", "/c"]);
    assert.deepEqual(sleeps, [1000]);
  } finally {
    scope.dispose();
  }
});

test("a request that finds a reset wait in progress joins it instead of calling early", async () => {
  const nowMs = 1_800_000_000_000;
  const resetSeconds = nowMs / 1000 + 1;
  const sentAt = [];
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    sentAt.push(path);
    return json({ path }, { headers: path === "/a" ? { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSeconds) } : {} });
  };
  const sleeps = [];
  const client = createClient({
    token: TOKEN,
    fetchImpl,
    now: () => nowMs,
    sleep: async (ms) => {
      sleeps.push(ms);
      await tick(30);
    },
  });
  await client.get("/a");
  const results = await Promise.all([client.get("/b"), client.get("/c")]);
  assert.deepEqual(results.map((result) => result.data.path), ["/b", "/c"]);
  assert.deepEqual(sleeps, [2000]);
  assert.deepEqual(sentAt, ["/a", "/b", "/c"]);
});

test("a reset wait longer than the remaining time is refused without sleeping", async () => {
  const nowMs = 1_800_000_000_000;
  const fetchImpl = async (url) =>
    json({}, { headers: new URL(url).pathname === "/a" ? { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(nowMs / 1000 + 5) } : {} });
  const { client, sleeps } = clientWith(fetchImpl, { now: () => nowMs });
  await client.get("/a");
  const scope = createCallScope({ budgetMs: 800 });
  try {
    const failure = await scope.run(() => client.get("/b")).catch((error) => error);
    assert.equal(errorClass(failure), "rate limited");
    assert.deepEqual(sleeps, []);
  } finally {
    scope.dispose();
  }
});
