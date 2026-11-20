import { createHash } from "node:crypto";
import { HARD_DAILY_LIMIT } from "./config.js";
import { addDays, utcDay } from "./util.js";

export const MAX_HISTORY_DAYS = 1000;
export const MAX_CACHE_ENTRIES = 12;
export const LEDGER_KEEP_DAYS = 7;
export const AUXILIARY_KEEP_DAYS = 30;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const KEY_PATTERN = /^[A-Za-z0-9_-]+$/;
const HISTORY_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.json$/;
const FAILURE_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})-(\d+)$/;
const SLOT_PATTERN = /^slot-\d+$/;
const MAX_FAILURES_PER_DAY = 2;

export function signatureOf({ numOfDays, dimensions }) {
  return `${numOfDays}|${dimensions.join(",")}`;
}

function cacheFile(key, signature) {
  return `cache/${key}/${createHash("sha256").update(signature).digest("hex").slice(0, 24)}.json`;
}

export function createState({ store, config, now = () => new Date(), pid = process.pid, legacyFile = null }) {
  let initialization = null;
  let ledgerPruned = false;

  async function importLegacy() {
    if (legacyFile === null || (await store.list("")).length > 0) return;
    const text = await store.readExternal(legacyFile);
    if (text === null) return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    for (const [key, project] of Object.entries(parsed?.projects ?? {})) {
      if (!KEY_PATTERN.test(key) || !project || typeof project !== "object") continue;
      for (const [day, entry] of Object.entries(project.history ?? {})) {
        if (DAY_PATTERN.test(day) && entry && typeof entry === "object") await store.writeJson(`history/${key}/${day}.json`, entry);
      }
      for (const cached of Object.values(project.cache ?? {})) {
        if (cached && Array.isArray(cached.dimensions) && Number.isInteger(cached.numOfDays)) {
          await store.writeJson(cacheFile(key, signatureOf(cached)), { signature: signatureOf(cached), ...cached });
        }
      }
      if (DAY_PATTERN.test(project.ledger?.day ?? "")) {
        const used = Math.min(Number.isInteger(project.ledger.count) ? project.ledger.count : 0, HARD_DAILY_LIMIT);
        for (let slot = 1; slot <= used; slot++) {
          await store.createExclusive(`ledger/${project.ledger.day}/${key}/slot-${slot}`, JSON.stringify({ purpose: "imported" }));
        }
      }
      if (DAY_PATTERN.test(project.lastCollectedDay ?? "")) {
        await store.createExclusive(`claims/${key}/${project.lastCollectedDay}`, JSON.stringify({ at: now().toISOString(), imported: true }));
      }
    }
  }

  function init() {
    initialization ??= (async () => {
      await store.ensureRoot();
      await importLegacy();
    })().catch((error) => {
      initialization = null;
      throw error;
    });
    return initialization;
  }

  async function pruneLedger(today) {
    if (ledgerPruned) return;
    ledgerPruned = true;
    try {
      const cutoff = addDays(today, -LEDGER_KEEP_DAYS);
      for (const name of await store.list("ledger")) {
        if (DAY_PATTERN.test(name) && name < cutoff) await store.removeTree(`ledger/${name}`);
      }
    } catch {
      return;
    }
  }

  async function reserve(key, purpose) {
    await init();
    const day = utcDay(now());
    const content = JSON.stringify({ pid, at: now().toISOString(), purpose });
    for (let slot = 1; slot <= config.dailyBudget; slot++) {
      if (await store.createExclusive(`ledger/${day}/${key}/slot-${slot}`, content)) {
        await pruneLedger(day);
        return slot;
      }
    }
    return null;
  }

  async function usedToday(key) {
    await init();
    const names = await store.list(`ledger/${utcDay(now())}/${key}`);
    return names.filter((name) => SLOT_PATTERN.test(name)).length;
  }

  async function exhaust(key) {
    await init();
    const day = utcDay(now());
    for (let slot = 1; slot <= HARD_DAILY_LIMIT; slot++) {
      try {
        await store.createExclusive(`ledger/${day}/${key}/slot-${slot}`, JSON.stringify({ pid, at: now().toISOString(), purpose: "exhausted" }));
      } catch {
        continue;
      }
    }
  }

  async function readCache(key, signature) {
    await init();
    const cached = await store.readJson(cacheFile(key, signature));
    return cached?.signature === signature && Array.isArray(cached.blocks) ? cached : null;
  }

  async function writeCache(key, signature, entry) {
    await init();
    await store.writeJson(cacheFile(key, signature), { signature, ...entry });
    const names = await store.list(`cache/${key}`);
    if (names.length <= MAX_CACHE_ENTRIES) return;
    const dated = [];
    for (const name of names) {
      const stored = await store.readJson(`cache/${key}/${name}`);
      dated.push({ name, fetchedAt: typeof stored?.fetchedAt === "string" ? stored.fetchedAt : "" });
    }
    dated.sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt));
    for (const { name } of dated.slice(0, dated.length - MAX_CACHE_ENTRIES)) await store.unlink(`cache/${key}/${name}`);
  }

  async function writeAttempt(key, attempt) {
    await init();
    await store.writeJson(`attempt/${key}.json`, attempt);
  }

  async function readAttempt(key) {
    await init();
    return store.readJson(`attempt/${key}.json`);
  }

  async function historyDays(key) {
    await init();
    return (await store.list(`history/${key}`))
      .map((name) => HISTORY_FILE_PATTERN.exec(name)?.[1])
      .filter(Boolean)
      .sort();
  }

  async function writeHistory(key, day, entry) {
    await init();
    await store.writeJson(`history/${key}/${day}.json`, entry);
  }

  async function readHistory(key, day) {
    await init();
    return store.readJson(`history/${key}/${day}.json`);
  }

  async function historyRange(key, from, to) {
    const result = {};
    for (const day of await historyDays(key)) {
      if (day < from || day > to) continue;
      const entry = await store.readJson(`history/${key}/${day}.json`);
      if (entry) result[day] = entry;
    }
    return result;
  }

  async function prune(key, today) {
    const historyCutoff = addDays(today, -MAX_HISTORY_DAYS);
    for (const day of await historyDays(key)) {
      if (day < historyCutoff) await store.unlink(`history/${key}/${day}.json`);
    }
    const cutoff = addDays(today, -AUXILIARY_KEEP_DAYS);
    for (const folder of ["claims", "failures"]) {
      for (const name of await store.list(`${folder}/${key}`)) {
        if (DAY_PATTERN.test(name.slice(0, 10)) && name.slice(0, 10) < cutoff) await store.unlink(`${folder}/${key}/${name}`);
      }
    }
  }

  async function tryClaim(key, name) {
    await init();
    return store.createExclusive(`claims/${key}/${name}`, JSON.stringify({ pid, at: now().toISOString() }));
  }

  async function claimInfo(key, name) {
    await init();
    const text = await store.readText(`claims/${key}/${name}`);
    if (text === null) return null;
    let at = Number.NaN;
    try {
      at = Date.parse(JSON.parse(text).at);
    } catch {
      at = Number.NaN;
    }
    if (Number.isNaN(at)) at = (await store.mtimeMs(`claims/${key}/${name}`)) ?? now().getTime();
    return { at };
  }

  async function dropClaim(key, name) {
    await init();
    await store.unlink(`claims/${key}/${name}`);
  }

  async function failuresSince(key, days) {
    await init();
    const failures = [];
    for (const name of await store.list(`failures/${key}`)) {
      const match = FAILURE_FILE_PATTERN.exec(name);
      if (!match || !days.includes(match[1])) continue;
      const stored = await store.readJson(`failures/${key}/${name}`);
      failures.push({ day: match[1], at: Date.parse(stored?.at) });
    }
    return failures;
  }

  async function recordFailure(key, today) {
    await init();
    const content = JSON.stringify({ pid, at: now().toISOString() });
    for (let attempt = 1; attempt <= MAX_FAILURES_PER_DAY; attempt++) {
      if (await store.createExclusive(`failures/${key}/${today}-${attempt}`, content)) return;
    }
  }

  return {
    init,
    reserve,
    usedToday,
    exhaust,
    readCache,
    writeCache,
    writeAttempt,
    readAttempt,
    historyDays,
    writeHistory,
    readHistory,
    historyRange,
    prune,
    tryClaim,
    claimInfo,
    dropClaim,
    failuresSince,
    recordFailure,
  };
}
