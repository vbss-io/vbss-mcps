import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BudgetExhaustedError, collectInspection, INSPECT_URL, inspectSite, probeInspection } from "../src/inspection.js";
import { createGoogleClient } from "../src/http.js";
import { createEnv, jsonResponse } from "./helpers.js";

const ACME = { siteUrl: "https://www.acme.test/", project: "acme-site" };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAY = "2026-11-18";

function urls(prefix, count) {
  return Array.from({ length: count }, (_, index) => `https://www.acme.test/${prefix}${index}`);
}

function pass() {
  return { inspectionResult: { indexStatusResult: { verdict: "PASS" } } };
}

async function withTempDir(work) {
  const dir = fs.mkdtempSync(path.join(HERE, ".tmp-inspect-"));
  try {
    return await work(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

function envWith(stateDir, api) {
  return createEnv({ sites: [ACME], extraConfig: { stateDir }, api });
}

const siteDirOf = (stateDir) => path.join(stateDir, "inspect", createHash("sha256").update(ACME.siteUrl).digest("hex").slice(0, 16));

test("the per-process budget counts calls, so 401 refreshes consume slots", async () => {
  const seen = new Set();
  const env = createEnv({
    sites: [ACME],
    api: async (call) => {
      if (!seen.has(call.body.inspectionUrl)) {
        seen.add(call.body.inspectionUrl);
        return jsonResponse(401, { error: { message: "expired" } });
      }
      return pass();
    },
  });
  const outcome = await inspectSite(env.ctx, ACME, urls("u", 15), DAY);
  assert.equal(env.apiCalls.length, 20);
  assert.equal(outcome.results.length, 10);
  assert.equal(outcome.unchecked, 5);
  assert.equal(outcome.failed, 0);
});

test("retries are disabled for inspection and budget notes do not accumulate across calls", async () => {
  const env = createEnv({ sites: [ACME], api: async () => jsonResponse(500, { error: { message: "boom jane@example.test" } }) });
  const first = await collectInspection(env.ctx, ACME, urls("u", 3), DAY);
  assert.equal(env.apiCalls.length, 3);
  assert.equal(env.sleeps.length, 0);
  const second = await collectInspection(env.ctx, ACME, urls("u", 3), DAY);
  assert.equal(env.apiCalls.length, 3);
  assert.deepEqual(second.notes, first.notes);
  assert.deepEqual(first.notes, ["acme-site (https://www.acme.test/): 3 URLs returned no index status today"]);
  assert.ok(!JSON.stringify(first).includes("jane@"));
  assert.ok(first.series.every((entry) => entry.points[0].value === null));
});

test("a budget stop is reported with the number of URLs left and not as failures", async () => {
  const env = createEnv({ sites: [ACME], api: async () => pass() });
  const first = await collectInspection(env.ctx, ACME, urls("u", 24), DAY);
  assert.equal(env.apiCalls.length, 20);
  assert.deepEqual(first.notes, []);
  const many = createEnv({ sites: [ACME], api: async () => pass() });
  const outcome = await inspectSite(many.ctx, ACME, urls("u", 20), DAY);
  assert.equal(outcome.unchecked, 0);
  const other = await collectInspection(many.ctx, ACME, [...urls("u", 20), ...urls("x", 2)], DAY);
  assert.deepEqual(other.notes, []);
  const exhausted = await collectInspection(many.ctx, ACME, urls("n", 3), "2026-11-19");
  assert.equal(exhausted.notes.length, 0);
  const tight = createEnv({ sites: [ACME], api: async () => pass() });
  await inspectSite(tight.ctx, ACME, urls("a", 20), DAY);
  const blocked = await collectInspection(tight.ctx, ACME, urls("b", 2), DAY);
  assert.match(blocked.notes[0], /call budget reached \(20 calls per site per day\), 2 URLs not inspected today/);
  assert.equal(tight.apiCalls.length, 20);
  assert.deepEqual(await probeInspection(tight.ctx, ACME, urls("c", 1), DAY), { available: false, reason: "call budget reached (urlInspection)" });
  const second = await collectInspection(tight.ctx, ACME, urls("b", 2), DAY);
  assert.deepEqual(second.notes, blocked.notes);
});

test("the client rethrows a budget error raised by onAttempt even in the middle of retries", async () => {
  const env = createEnv({ api: async () => jsonResponse(500, { error: { message: "x" } }) });
  let attempts = 0;
  await assert.rejects(
    env.client.request("POST", INSPECT_URL, {}, {
      retries: 5,
      onAttempt: () => {
        attempts += 1;
        if (attempts > 2) throw new BudgetExhaustedError();
      },
    }),
    (error) => error.budgetExhausted === true
  );
  assert.equal(attempts, 3);
  assert.equal(env.apiCalls.length, 2);
  assert.ok(createGoogleClient);
});

test("GSC_STATE_DIR shares the call budget and results across processes with exclusive slots", () =>
  withTempDir(async (stateDir) => {
    const first = envWith(stateDir, async () => pass());
    const one = await inspectSite(first.ctx, ACME, urls("u", 12), DAY);
    assert.equal(one.results.length, 12);
    assert.equal(first.apiCalls.length, 12);
    const second = envWith(stateDir, async () => pass());
    const reuse = await inspectSite(second.ctx, ACME, urls("u", 12), DAY);
    assert.equal(second.apiCalls.length, 0);
    assert.equal(reuse.results.length, 12);
    const fresh = await inspectSite(second.ctx, ACME, urls("v", 12), DAY);
    assert.equal(second.apiCalls.length, 8);
    assert.equal(fresh.results.length, 8);
    assert.equal(fresh.unchecked, 4);
    const slots = fs.readdirSync(path.join(siteDirOf(stateDir), DAY)).filter((name) => name.startsWith("slot-"));
    assert.equal(slots.length, 20);
    const third = envWith(stateDir, async () => pass());
    const none = await inspectSite(third.ctx, ACME, urls("w", 2), DAY);
    assert.equal(third.apiCalls.length, 0);
    assert.equal(none.unchecked, 2);
    const stored = fs.readdirSync(path.join(siteDirOf(stateDir), DAY)).filter((name) => name.startsWith("result-"));
    assert.equal(stored.length, 20);
    for (const name of stored) assert.ok(!fs.readFileSync(path.join(siteDirOf(stateDir), DAY, name), "utf8").includes("acme.test"));
  }));

test("an unavailable verdict and failed URLs are shared through the state directory", () =>
  withTempDir(async (stateDir) => {
    const first = envWith(stateDir, async () => jsonResponse(403, { error: { message: "no" } }));
    const one = await inspectSite(first.ctx, ACME, urls("u", 3), DAY);
    assert.equal(one.unavailable, "permission denied (urlInspection)");
    const second = envWith(stateDir, async () => pass());
    const two = await inspectSite(second.ctx, ACME, urls("u", 3), DAY);
    assert.equal(second.apiCalls.length, 0);
    assert.equal(two.unavailable, "permission denied (urlInspection)");
  }));

test("failed URLs are stored for the day and not inspected again by another process", () =>
  withTempDir(async (stateDir) => {
    const first = envWith(stateDir, async () => jsonResponse(500, { error: { message: "x" } }));
    assert.equal((await inspectSite(first.ctx, ACME, urls("u", 2), DAY)).failed, 2);
    const second = envWith(stateDir, async () => pass());
    const again = await inspectSite(second.ctx, ACME, urls("u", 2), DAY);
    assert.equal(second.apiCalls.length, 0);
    assert.equal(again.failed, 2);
  }));

test("old day folders are pruned and a broken state directory fails closed", () =>
  withTempDir(async (stateDir) => {
    const siteDir = siteDirOf(stateDir);
    fs.mkdirSync(path.join(siteDir, "2026-10-01"), { recursive: true });
    fs.mkdirSync(path.join(siteDir, "2026-11-17"), { recursive: true });
    fs.writeFileSync(path.join(siteDir, "notes.txt"), "keep");
    const env = envWith(stateDir, async () => pass());
    await inspectSite(env.ctx, ACME, urls("u", 1), DAY);
    assert.deepEqual(fs.readdirSync(siteDir).sort(), ["2026-11-17", "2026-11-18", "notes.txt"]);
    const blockerFile = path.join(stateDir, "not-a-dir");
    fs.writeFileSync(blockerFile, "x");
    const broken = envWith(blockerFile, async () => pass());
    const outcome = await inspectSite(broken.ctx, ACME, urls("u", 2), DAY);
    assert.equal(broken.apiCalls.length, 0);
    assert.equal(outcome.unchecked, 2);
    assert.equal(outcome.results.length, 0);
  }));

test("an unreadable result file and a stale marker are ignored", () =>
  withTempDir(async (stateDir) => {
    const dayDir = path.join(siteDirOf(stateDir), DAY);
    fs.mkdirSync(dayDir, { recursive: true });
    const url = urls("u", 1)[0];
    fs.writeFileSync(path.join(dayDir, `result-${createHash("sha256").update(url).digest("hex").slice(0, 16)}.json`), "not json");
    fs.writeFileSync(path.join(dayDir, "unavailable.json"), JSON.stringify({ reason: 5 }));
    const env = envWith(stateDir, async () => pass());
    const outcome = await inspectSite(env.ctx, ACME, [url], DAY);
    assert.equal(outcome.results.length, 1);
    assert.equal(env.apiCalls.length, 1);
  }));

test("an unwritable result file does not break the run", () =>
  withTempDir(async (stateDir) => {
    const dayDir = path.join(siteDirOf(stateDir), DAY);
    const url = urls("u", 1)[0];
    fs.mkdirSync(path.join(dayDir, `result-${createHash("sha256").update(url).digest("hex").slice(0, 16)}.json`), { recursive: true });
    const env = envWith(stateDir, async () => jsonResponse(403, { error: { message: "no" } }));
    fs.mkdirSync(path.join(dayDir, "unavailable.json"), { recursive: true });
    const outcome = await inspectSite(env.ctx, ACME, [url], DAY);
    assert.equal(outcome.unavailable, "permission denied (urlInspection)");
    const ok = envWith(stateDir, async () => pass());
    const second = await inspectSite(ok.ctx, ACME, [url], "2026-11-19");
    assert.equal(second.results.length, 1);
    fs.mkdirSync(path.join(siteDirOf(stateDir), "2026-11-20", `result-${createHash("sha256").update(url).digest("hex").slice(0, 16)}.json`), { recursive: true });
    const third = await inspectSite(ok.ctx, ACME, [url], "2026-11-20");
    assert.equal(third.results.length, 1);
  }));

test("an unusable state directory reports its own class and spends no calls", () =>
  withTempDir(async (stateDir) => {
    const blockerFile = path.join(stateDir, "not-a-dir");
    fs.writeFileSync(blockerFile, "x");
    const env = envWith(blockerFile, async () => pass());
    const outcome = await inspectSite(env.ctx, ACME, urls("u", 2), DAY);
    assert.equal(outcome.unavailable, "state dir unavailable");
    assert.equal(env.apiCalls.length, 0);
    const result = await collectInspection(env.ctx, ACME, urls("u", 2), DAY);
    assert.deepEqual(result.notes, ["acme-site (https://www.acme.test/): url inspection unavailable, state dir unavailable"]);
    assert.ok(result.series.every((entry) => entry.points[0].value === null));
    assert.deepEqual(await probeInspection(env.ctx, ACME, urls("u", 1), DAY), { available: false, reason: "state dir unavailable" });
  }));
