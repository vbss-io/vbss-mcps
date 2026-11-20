import path from "node:path";
import fsPromises from "node:fs/promises";

export const STATE_VERSION = 1;
export const HISTORY_CAP_DAYS = 1000;
export const INSIGHTS_CACHE_CAP_DAYS = 120;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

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

export function emptyEntry() {
  return { token: null, seedHash: null, obtainedAt: null, expiresAt: null, expiryKnown: false, history: {}, insightsCache: {} };
}

export function normalizeState(raw) {
  const state = { version: STATE_VERSION, accounts: {} };
  if (!isObject(raw) || !isObject(raw.accounts)) return state;
  for (const [key, value] of Object.entries(raw.accounts)) {
    if (!isObject(value)) continue;
    state.accounts[key] = {
      token: text(value.token),
      seedHash: text(value.seedHash),
      obtainedAt: text(value.obtainedAt),
      expiresAt: text(value.expiresAt),
      expiryKnown: value.expiryKnown === true,
      history: normalizeHistory(value.history),
      insightsCache: normalizeCache(value.insightsCache),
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

export function createStateStore({ file, fs = fsPromises }) {
  let queue = Promise.resolve();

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

  async function write(state) {
    const temp = `${file}.tmp`;
    try {
      await fs.mkdir(path.dirname(file)).catch((error) => {
        if (error?.code !== "EEXIST") throw error;
      });
      await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await fs.rename(temp, file);
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw new Error(`state file could not be written: ${error?.code ?? "unknown error"}`);
    }
  }

  function transaction(fn) {
    const run = queue.then(async () => {
      const state = await read();
      let dirty = false;
      const result = await fn(state, () => {
        dirty = true;
      });
      if (dirty) await write(state);
      return result;
    });
    queue = run.catch(() => {});
    return run;
  }

  return { read: () => queue.then(read), transaction, file };
}
