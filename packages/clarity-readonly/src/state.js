import { createHash } from "node:crypto";
import { COLLECTION_RESERVE, HARD_DAILY_LIMIT } from "./config.js";
import { instantOf, isExhaustedMarker, normalizeAttempt, normalizeCache, normalizeHistoryEntry } from "./schemas.js";
import { addDays, isRealDay, localDay, utcDay } from "./util.js";

export const MAX_HISTORY_DAYS = 1000;
export const MAX_CACHE_ENTRIES = 12;
export const LEDGER_KEEP_DAYS = 7;
export const AUXILIARY_KEEP_DAYS = 30;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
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

export function createState({ store, config, now = () => new Date(), pid = process.pid }) {
  let initialization = null;
  let ledgerPruned = false;

  function init() {
    initialization ??= store.ensureRoot().catch((error) => {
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

  const slotPath = (key, slot) => `ledger/${utcDay(now())}/${key}/slot-${slot}`;

  function liveLimit() {
    return Math.max(0, config.dailyBudget - COLLECTION_RESERVE);
  }

  async function reserve(key, purpose) {
    await init();
    const day = utcDay(now());
    const content = JSON.stringify({ pid, at: now().toISOString(), purpose });
    const order =
      purpose === "live"
        ? Array.from({ length: liveLimit() }, (_, index) => index + 1)
        : Array.from({ length: config.dailyBudget }, (_, index) => config.dailyBudget - index);
    for (const slot of order) {
      if (await store.createExclusive(slotPath(key, slot), content)) {
        await pruneLedger(day);
        return slot;
      }
    }
    return null;
  }

  async function slotNames(key) {
    await init();
    return (await store.list(`ledger/${utcDay(now())}/${key}`)).filter((name) => SLOT_PATTERN.test(name));
  }

  async function usedToday(key) {
    let used = 0;
    for (const name of await slotNames(key)) {
      if (!isExhaustedMarker(await store.readJson(`ledger/${utcDay(now())}/${key}/${name}`))) used += 1;
    }
    return used;
  }

  async function slotsLeft(key) {
    return Math.max(0, config.dailyBudget - (await slotNames(key)).length);
  }

  async function exhaust(key) {
    await init();
    for (let slot = 1; slot <= HARD_DAILY_LIMIT; slot++) {
      try {
        await store.createExclusive(slotPath(key, slot), JSON.stringify({ purpose: "exhausted" }));
      } catch {
        continue;
      }
    }
  }

  async function readCache(key, signature) {
    await init();
    return normalizeCache(await store.readJson(cacheFile(key, signature)), signature, now().getTime());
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
    for (const { name } of dated) {
      if ((await store.list(`cache/${key}`)).length <= MAX_CACHE_ENTRIES) return;
      await store.unlink(`cache/${key}/${name}`);
    }
  }

  async function writeAttempt(key, attempt) {
    await init();
    await store.writeJson(`attempt/${key}.json`, attempt);
  }

  async function readAttempt(key) {
    await init();
    return normalizeAttempt(await store.readJson(`attempt/${key}.json`), now().getTime());
  }

  async function historyFileDays(key) {
    await init();
    return (await store.list(`history/${key}`))
      .map((name) => HISTORY_FILE_PATTERN.exec(name)?.[1])
      .filter((day) => isRealDay(day))
      .sort();
  }

  async function scanHistory(key) {
    const today = localDay(now(), config.timezone);
    const valid = [];
    const invalidDays = [];
    for (const day of await historyFileDays(key)) {
      if (day > today) continue;
      const normalized = normalizeHistoryEntry(await store.readJson(`history/${key}/${day}.json`), now().getTime());
      if (normalized === null) invalidDays.push(day);
      else valid.push({ day, normalized });
    }
    return { valid, invalidDays };
  }

  async function historyDays(key) {
    return (await scanHistory(key)).valid.map((item) => item.day);
  }

  async function writeHistory(key, day, entry) {
    await init();
    await store.writeJson(`history/${key}/${day}.json`, entry);
  }

  async function readHistory(key, day) {
    await init();
    return normalizeHistoryEntry(await store.readJson(`history/${key}/${day}.json`), now().getTime())?.entry ?? null;
  }

  async function historyRange(key, from, to) {
    const entries = {};
    const scan = await scanHistory(key);
    let invalid = scan.invalidDays.filter((day) => day >= from && day <= to).length;
    let remapped = 0;
    for (const { day, normalized } of scan.valid) {
      if (day < from || day > to) continue;
      entries[day] = normalized.entry;
      invalid += normalized.invalid;
      remapped += normalized.remapped;
    }
    return { entries, invalid, remapped };
  }

  async function prune(key, today) {
    const historyCutoff = addDays(today, -MAX_HISTORY_DAYS);
    for (const day of await historyFileDays(key)) {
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
    let at = null;
    try {
      at = instantOf(JSON.parse(text).at, now().getTime());
    } catch {
      at = null;
    }
    return { at: at ?? (await store.mtimeMs(`claims/${key}/${name}`)) ?? now().getTime() };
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
      failures.push({ day: match[1], at: instantOf(stored?.at, now().getTime()) ?? Number.NaN });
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
    slotsLeft,
    liveLimit,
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
