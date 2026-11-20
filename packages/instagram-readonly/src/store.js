import { randomBytes } from "node:crypto";
import path from "node:path";
import fsPromises from "node:fs/promises";
import { importLegacy, legacySeenSeeds } from "./legacy.js";
import { defaultSleep } from "./util.js";

export const HISTORY_CAP_DAYS = 1000;
export const DAILY_CACHE_CAP_DAYS = 120;
export const MEDIA_CACHE_CAP = 1000;
export const FLAG_TTL_MS = 7 * 86400000;
export const WAIT_MS = 20000;
export const ORPHAN_MS = 2 * 60000;
export const IMPORT_RETRIES = 5;
export const TRANSIENT_ATTEMPTS = 6;

const TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.json$/;
const SEGMENT = /^[A-Za-z0-9_.-]+$/;

function codeOf(error) {
  return error?.code ?? "unknown error";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function seqName(seq) {
  return String(seq).padStart(6, "0");
}

export function createStore({
  dir,
  legacyFile = null,
  fs = fsPromises,
  sleep = defaultSleep,
  now = Date.now,
  pid = process.pid,
  random = () => randomBytes(4).toString("hex"),
}) {
  const made = new Set();
  let ready = null;

  const abs = (rel) => path.join(dir, ...rel.split("/"));

  async function makeDirectory(target) {
    if (made.has(target)) return;
    try {
      await fs.mkdir(target);
    } catch (error) {
      if (error?.code !== "EEXIST") throw new Error(`state directory could not be used: ${codeOf(error)}`);
    }
    made.add(target);
  }

  async function ensureParent(rel) {
    await makeDirectory(dir);
    const parts = rel.split("/").slice(0, -1);
    let current = dir;
    for (const part of parts) {
      current = path.join(current, part);
      await makeDirectory(current);
    }
  }

  async function retryTransient(operation) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        if (!TRANSIENT_CODES.has(error?.code) || attempt >= TRANSIENT_ATTEMPTS) throw error;
        await sleep(10 * 2 ** (attempt - 1));
      }
    }
  }

  async function exclusiveRaw(rel, data) {
    await ensureParent(rel);
    let handle;
    try {
      handle = await retryTransient(() => fs.open(abs(rel), "wx", 0o600));
    } catch (error) {
      if (error?.code === "EEXIST") return false;
      throw new Error(`state file could not be created: ${codeOf(error)}`);
    }
    try {
      await handle.writeFile(JSON.stringify(data));
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.rm(abs(rel), { force: true }).catch(() => {});
      throw new Error(`state file could not be created: ${codeOf(error)}`);
    }
    await handle.close().catch(() => {});
    return true;
  }

  async function writeJsonRaw(rel, data) {
    await ensureParent(rel);
    const target = abs(rel);
    const temp = `${target}.${pid}.${random()}.tmp`;
    try {
      await fs.writeFile(temp, `${JSON.stringify(data)}\n`, { encoding: "utf8", mode: 0o600 });
      await retryTransient(() => fs.rename(temp, target));
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {});
      throw new Error(`state file could not be written: ${codeOf(error)}`);
    }
  }

  async function readJsonRaw(rel) {
    let raw;
    try {
      raw = await retryTransient(() => fs.readFile(abs(rel), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      if (TRANSIENT_CODES.has(error?.code)) return null;
      throw new Error(`state file could not be read: ${codeOf(error)}`);
    }
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async function listRaw(rel) {
    try {
      return await fs.readdir(abs(rel));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw new Error(`state directory could not be read: ${codeOf(error)}`);
    }
  }

  async function ageRaw(rel) {
    try {
      return Math.max(0, now() - (await fs.stat(abs(rel))).mtimeMs);
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw new Error(`state file could not be read: ${codeOf(error)}`);
    }
  }

  async function createTokenRaw(key, fields) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const seqs = (await listRaw(`tokens/${key}`))
        .map((name) => /^(\d{6})\.json$/.exec(name)?.[1])
        .filter(Boolean)
        .map(Number);
      const next = Math.max(0, ...seqs) + 1;
      if (await exclusiveRaw(`tokens/${key}/${seqName(next)}.json`, fields)) return next;
    }
    throw new Error("state file could not be created: token sequence is busy");
  }

  async function createTokenAtRaw(key, seq, fields) {
    const rel = `tokens/${key}/${seqName(seq)}.json`;
    if (await exclusiveRaw(rel, fields)) return true;
    const age = await ageRaw(rel);
    if (age === null || age < ORPHAN_MS || (await readJsonRaw(rel)) !== null) return false;
    await fs.rm(abs(rel), { force: true }).catch(() => {});
    return exclusiveRaw(rel, fields);
  }

  async function waitFor(check) {
    const deadline = now() + WAIT_MS;
    let delay = 25;
    for (let round = 0; round < 80; round++) {
      const value = await check();
      if (value) return value;
      if (now() >= deadline) return null;
      await sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
    return null;
  }

  async function runImport() {
    let legacy = null;
    try {
      legacy = JSON.parse(await fs.readFile(legacyFile, "utf8"));
    } catch {
      legacy = null;
    }
    await importLegacy({ createTokenAt: createTokenAtRaw, exclusive: exclusiveRaw }, legacy);
    await writeJsonRaw("legacy-import.done", { at: new Date(now()).toISOString() });
  }

  async function rescueImport() {
    let latest = "legacy-import.started";
    let retries = 0;
    for (let attempt = 1; attempt <= IMPORT_RETRIES; attempt++) {
      if ((await ageRaw(`legacy-import.retry${attempt}`)) !== null) {
        latest = `legacy-import.retry${attempt}`;
        retries = attempt;
      }
    }
    const info = await readJsonRaw(latest);
    const age = (await ageRaw(latest)) ?? 0;
    if ((info !== null && age < ORPHAN_MS) || retries >= IMPORT_RETRIES) return false;
    if (!(await exclusiveRaw(`legacy-import.retry${retries + 1}`, { at: new Date(now()).toISOString() }))) return false;
    await runImport();
    return true;
  }

  async function initialize() {
    await makeDirectory(dir);
    if (legacyFile === null) return;
    if (await readJsonRaw("legacy-import.done")) return;
    if (await exclusiveRaw("legacy-import.started", { at: new Date(now()).toISOString() })) {
      await runImport();
      return;
    }
    await waitFor(async () => (await readJsonRaw("legacy-import.done")) || (await rescueImport()));
  }

  function guarded(fn) {
    return async (...args) => {
      if (ready === null) {
        ready = initialize().catch((error) => {
          ready = null;
          throw error;
        });
      }
      await ready;
      return fn(...args);
    };
  }

  const exclusive = guarded(exclusiveRaw);
  const writeJson = guarded(writeJsonRaw);
  const readJson = guarded(readJsonRaw);
  const list = guarded(listRaw);
  const ageMs = guarded(ageRaw);
  const remove = guarded(async (rel) => {
    await fs.rm(abs(rel), { force: true }).catch(() => {});
  });

  async function prune(rel, cap, order) {
    const names = await listRaw(rel);
    if (names.length <= cap) return;
    const ranked = await order(names);
    for (const name of ranked.slice(0, names.length - cap)) await fs.rm(abs(`${rel}/${name}`), { force: true }).catch(() => {});
  }

  const byName = async (names) => [...names].sort();

  async function byMtime(rel, names) {
    const rows = [];
    for (const name of names) {
      let mtime = 0;
      try {
        mtime = (await fs.stat(abs(`${rel}/${name}`))).mtimeMs;
      } catch {
        mtime = 0;
      }
      rows.push([name, mtime]);
    }
    return rows.sort((a, b) => a[1] - b[1]).map((row) => row[0]);
  }

  const recordTotals = guarded(async (key, day, totals) => {
    await writeJsonRaw(`history/${key}/${day}.json`, {
      followers: totals.followers ?? null,
      follows: totals.follows ?? null,
      mediaCount: totals.mediaCount ?? null,
    });
    await prune(`history/${key}`, HISTORY_CAP_DAYS, byName);
  });

  const historyDays = guarded(async (key) =>
    (await listRaw(`history/${key}`))
      .map((name) => DAY_FILE.exec(name)?.[1])
      .filter(Boolean)
      .sort()
  );

  const readHistory = guarded(async (key, days) => {
    const history = {};
    for (const day of days) {
      const row = await readJsonRaw(`history/${key}/${day}.json`);
      if (isObject(row)) history[day] = { followers: row.followers ?? null, follows: row.follows ?? null, mediaCount: row.mediaCount ?? null };
    }
    return history;
  });

  const readDailyValue = guarded(async (key, metric, day) => {
    const row = await readJsonRaw(`cache/${key}/daily/${day}.${metric}.json`);
    return isObject(row) && Number.isFinite(row.value) ? row.value : undefined;
  });

  const writeDailyValue = guarded(async (key, metric, day, value) => {
    await writeJsonRaw(`cache/${key}/daily/${day}.${metric}.json`, { value });
  });

  const pruneDailyCache = guarded((key) => prune(`cache/${key}/daily`, DAILY_CACHE_CAP_DAYS * 8, byName));

  const readMediaCache = guarded(async (key, ids) => {
    const cache = {};
    for (const id of ids) {
      if (!SEGMENT.test(id)) continue;
      const row = await readJsonRaw(`cache/${key}/media/${id}.json`);
      if (isObject(row) && typeof row.fetchedAt === "string" && isObject(row.values)) cache[id] = row;
    }
    return cache;
  });

  const writeMediaCache = guarded(async (key, items) => {
    for (const [id, row] of Object.entries(items)) {
      if (SEGMENT.test(id)) await writeJsonRaw(`cache/${key}/media/${id}.json`, row);
    }
    await prune(`cache/${key}/media`, MEDIA_CACHE_CAP, (names) => byMtime(`cache/${key}/media`, names));
  });

  const hasFlag = guarded(async (key, name) => {
    const age = await ageRaw(`flags/${key}/${name}.json`);
    return age !== null && age <= FLAG_TTL_MS;
  });

  const setFlag = guarded(async (key, name) => {
    await writeJsonRaw(`flags/${key}/${name}.json`, { at: new Date(now()).toISOString() });
  });

  const listSeqs = guarded(async (key) =>
    (await listRaw(`tokens/${key}`))
      .map((name) => /^(\d{6})\.json$/.exec(name)?.[1])
      .filter(Boolean)
      .map(Number)
      .sort((a, b) => b - a)
  );

  const readToken = guarded(async (key, seq) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const row = await readJsonRaw(`tokens/${key}/${seqName(seq)}.json`);
      if (isObject(row) && typeof row.token === "string") return row;
      await sleep(10 * 2 ** attempt);
    }
    return null;
  });

  const createToken = guarded((key, fields) => createTokenRaw(key, fields));
  const createTokenAt = guarded((key, seq, fields) => createTokenAtRaw(key, seq, fields));

  const legacySeedPending = guarded(async (hash) => {
    if (legacyFile === null || (await readJsonRaw("legacy-import.done"))) return false;
    try {
      return legacySeenSeeds(JSON.parse(await fs.readFile(legacyFile, "utf8"))).has(hash);
    } catch {
      return false;
    }
  });

  const api = {
    dir,
    now,
    sleep,
    exclusive,
    writeJson,
    readJson,
    list,
    ageMs,
    remove,
    waitFor,
    recordTotals,
    historyDays,
    readHistory,
    readDailyValue,
    writeDailyValue,
    pruneDailyCache,
    readMediaCache,
    writeMediaCache,
    hasFlag,
    setFlag,
    listSeqs,
    readToken,
    createToken,
    createTokenAt,
    legacySeedPending,
    ready: guarded(async () => true),
  };
  return api;
}
