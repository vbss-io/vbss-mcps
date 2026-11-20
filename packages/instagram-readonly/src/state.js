import { randomBytes } from "node:crypto";
import path from "node:path";
import fsPromises from "node:fs/promises";
import { defaultSleep } from "./util.js";

export const STATE_VERSION = 1;
export const HISTORY_CAP_DAYS = 1000;
export const INSIGHTS_CACHE_CAP_DAYS = 120;
export const MEDIA_CACHE_CAP = 1000;
export const ADOPTED_SEEDS_CAP = 10;
export const LOCK_WAIT_MS = 15000;
export const LOCK_STALE_MS = 60000;
export const LOCK_MAX_DELAY_MS = 500;
export const RENAME_ATTEMPTS = 5;
export const FENCE_ATTEMPTS = 3;

class LockLostError extends Error {}

const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MEDIA_VALUE_KEYS = ["reach", "views", "total_interactions"];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" && value !== "" ? value : null;
}

function count(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeHistory(raw) {
  const history = {};
  if (!isObject(raw)) return history;
  for (const [day, row] of Object.entries(raw)) {
    if (!DAY_PATTERN.test(day) || !isObject(row)) continue;
    history[day] = { followers: count(row.followers), follows: count(row.follows), mediaCount: count(row.mediaCount) };
  }
  return history;
}

function normalizeCache(raw) {
  const cache = {};
  if (!isObject(raw)) return cache;
  for (const [day, row] of Object.entries(raw)) {
    if (!DAY_PATTERN.test(day) || !isObject(row)) continue;
    const values = {};
    for (const [metric, value] of Object.entries(row)) {
      if (count(value) !== null) values[metric] = value;
    }
    cache[day] = values;
  }
  return cache;
}

function normalizeMediaCache(raw) {
  const cache = {};
  if (!isObject(raw)) return cache;
  for (const [id, row] of Object.entries(raw)) {
    if (!isObject(row) || text(row.fetchedAt) === null || text(row.publishedAt) === null || !isObject(row.values)) continue;
    const values = {};
    for (const key of MEDIA_VALUE_KEYS) values[key] = count(row.values[key]);
    cache[id] = { fetchedAt: row.fetchedAt, publishedAt: row.publishedAt, values };
  }
  return cache;
}

function normalizeSeeds(raw, seedHash) {
  const seeds = Array.isArray(raw) ? raw.filter((item) => typeof item === "string" && item !== "") : [];
  if (seedHash !== null && !seeds.includes(seedHash)) seeds.push(seedHash);
  return seeds.slice(-ADOPTED_SEEDS_CAP);
}

export function emptyEntry() {
  return {
    token: null,
    seedHash: null,
    adoptedSeeds: [],
    obtainedAt: null,
    expiresAt: null,
    expiryKnown: false,
    refreshFailedAt: null,
    refreshError: null,
    history: {},
    insightsCache: {},
    mediaCache: {},
  };
}

export function normalizeState(raw) {
  const state = { version: STATE_VERSION, accounts: {} };
  if (!isObject(raw) || !isObject(raw.accounts)) return state;
  for (const [key, value] of Object.entries(raw.accounts)) {
    if (!isObject(value)) continue;
    const seedHash = text(value.seedHash);
    state.accounts[key] = {
      token: text(value.token),
      seedHash,
      adoptedSeeds: normalizeSeeds(value.adoptedSeeds, seedHash),
      obtainedAt: text(value.obtainedAt),
      expiresAt: text(value.expiresAt),
      expiryKnown: value.expiryKnown === true,
      refreshFailedAt: text(value.refreshFailedAt),
      refreshError: text(value.refreshError),
      history: normalizeHistory(value.history),
      insightsCache: normalizeCache(value.insightsCache),
      mediaCache: normalizeMediaCache(value.mediaCache),
    };
  }
  return state;
}

function capByDay(map, cap) {
  const days = Object.keys(map).sort();
  for (const day of days.slice(0, Math.max(0, days.length - cap))) delete map[day];
}

export function entryOf(state, key) {
  if (!state.accounts[key]) state.accounts[key] = emptyEntry();
  return state.accounts[key];
}

export function recordTotals(entry, day, totals) {
  entry.history[day] = {
    followers: totals.followers ?? null,
    follows: totals.follows ?? null,
    mediaCount: totals.mediaCount ?? null,
  };
  capByDay(entry.history, HISTORY_CAP_DAYS);
}

export function mergeInsightsCache(entry, days) {
  for (const [day, values] of Object.entries(days)) {
    entry.insightsCache[day] = { ...(entry.insightsCache[day] ?? {}), ...values };
  }
  capByDay(entry.insightsCache, INSIGHTS_CACHE_CAP_DAYS);
}

export function mergeMediaCache(entry, items) {
  Object.assign(entry.mediaCache, items);
  const ids = Object.keys(entry.mediaCache).sort((a, b) => (entry.mediaCache[a].publishedAt < entry.mediaCache[b].publishedAt ? -1 : 1));
  for (const id of ids.slice(0, Math.max(0, ids.length - MEDIA_CACHE_CAP))) delete entry.mediaCache[id];
}

export function createStateStore({
  file,
  fs = fsPromises,
  sleep = defaultSleep,
  now = Date.now,
  pid = process.pid,
  random = () => randomBytes(4).toString("hex"),
}) {
  let queue = Promise.resolve();
  const lockFile = `${file}.lock`;

  async function read() {
    let raw;
    try {
      raw = await fs.readFile(file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return normalizeState(null);
      throw new Error(`state file could not be read: ${error?.code ?? "unknown error"}`);
    }
    try {
      return normalizeState(JSON.parse(raw));
    } catch {
      throw new Error("state file is not valid JSON, refusing to overwrite it");
    }
  }

  async function renameWithRetry(from, to) {
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.rename(from, to);
        return;
      } catch (error) {
        if (!RENAME_RETRY_CODES.has(error?.code) || attempt >= RENAME_ATTEMPTS) throw error;
        await sleep(20 * 2 ** (attempt - 1));
      }
    }
  }

  async function write(state, owner) {
    const temp = `${file}.${pid}.${random()}.tmp`;
    try {
      await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      if (!(await holdsLock(owner))) throw new LockLostError();
      await renameWithRetry(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      if (error instanceof LockLostError) throw error;
      throw new Error(`state file could not be written: ${error?.code ?? "unknown error"}`);
    }
  }

  async function ensureDirectory() {
    try {
      await fs.mkdir(path.dirname(file));
    } catch (error) {
      if (error?.code !== "EEXIST") throw new Error(`state file could not be locked: ${error?.code ?? "unknown error"}`);
    }
  }

  async function takeOverIfStale() {
    let info;
    try {
      info = await fs.stat(lockFile);
    } catch (error) {
      return error?.code === "ENOENT";
    }
    if (now() - info.mtimeMs <= LOCK_STALE_MS) return false;
    const parked = `${lockFile}.stale.${pid}.${random()}`;
    try {
      await fs.rename(lockFile, parked);
    } catch (error) {
      return error?.code === "ENOENT";
    }
    await fs.rm(parked, { force: true }).catch(() => {});
    return true;
  }

  async function acquire() {
    const deadline = now() + LOCK_WAIT_MS;
    const owner = `${pid}.${random()}`;
    let delay = 25;
    for (;;) {
      let handle;
      try {
        handle = await fs.open(lockFile, "wx");
      } catch (error) {
        if (error?.code !== "EEXIST") throw new Error(`state file could not be locked: ${error?.code ?? "unknown error"}`);
        if (await takeOverIfStale()) continue;
        if (now() >= deadline) throw new Error("state file is locked by another process, try again later");
        await sleep(delay);
        delay = Math.min(delay * 2, LOCK_MAX_DELAY_MS);
        continue;
      }
      try {
        await handle.writeFile(JSON.stringify({ pid, owner, at: new Date(now()).toISOString() }));
      } catch (error) {
        await handle.close().catch(() => {});
        await fs.rm(lockFile, { force: true }).catch(() => {});
        throw new Error(`state file could not be locked: ${error?.code ?? "unknown error"}`);
      }
      await handle.close().catch(() => {});
      return owner;
    }
  }

  async function holdsLock(owner) {
    try {
      return JSON.parse(await fs.readFile(lockFile, "utf8")).owner === owner;
    } catch {
      return false;
    }
  }

  async function release(owner) {
    if (await holdsLock(owner)) await fs.rm(lockFile, { force: true }).catch(() => {});
  }

  async function transaction(fn) {
    for (let attempt = 1; ; attempt++) {
      await ensureDirectory();
      const owner = await acquire();
      try {
        const state = await read();
        let dirty = false;
        const result = await fn(state, () => {
          dirty = true;
        });
        if (dirty) await write(state, owner);
        return result;
      } catch (error) {
        if (!(error instanceof LockLostError)) throw error;
        if (attempt >= FENCE_ATTEMPTS) throw new Error("state file lock was lost to another process, try again later");
      } finally {
        await release(owner);
      }
    }
  }

  function serialized(fn) {
    const run = queue.then(() => transaction(fn));
    queue = run.catch(() => {});
    return run;
  }

  return { read: () => queue.then(read), transaction: serialized, file };
}
