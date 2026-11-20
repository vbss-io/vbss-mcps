import { randomBytes } from "node:crypto";
import path from "node:path";

export const STATE_VERSION = 1;
export const MAX_HISTORY_DAYS = 1000;
export const MAX_CACHE_ENTRIES = 12;
export const LOCK_TIMEOUT_MS = 10000;
export const LOCK_STALE_MS = 60000;

const TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const TRANSIENT_ATTEMPTS = 4;
const LOCK_BUSY_CODES = new Set(["EEXIST", "EPERM", "EBUSY"]);
const MAX_LOCK_DELAY_MS = 250;
const MAX_TRANSACTION_ATTEMPTS = 5;

function randomSuffix() {
  return randomBytes(4).toString("hex");
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emptyProject() {
  return { ledger: { day: null, count: 0 }, lastCollectedDay: null, collection: null, failures: null, lastAttempt: null, history: {}, cache: {} };
}

function normalizeProject(raw) {
  const base = emptyProject();
  if (!raw || typeof raw !== "object") return base;
  return {
    ledger: {
      day: typeof raw.ledger?.day === "string" ? raw.ledger.day : null,
      count: Number.isInteger(raw.ledger?.count) && raw.ledger.count >= 0 ? raw.ledger.count : 0,
    },
    lastCollectedDay: typeof raw.lastCollectedDay === "string" ? raw.lastCollectedDay : null,
    collection: raw.collection && typeof raw.collection === "object" ? raw.collection : null,
    failures: raw.failures && typeof raw.failures === "object" ? raw.failures : null,
    lastAttempt: raw.lastAttempt && typeof raw.lastAttempt === "object" ? raw.lastAttempt : null,
    history: raw.history && typeof raw.history === "object" ? raw.history : {},
    cache: raw.cache && typeof raw.cache === "object" ? raw.cache : {},
  };
}

export function projectOf(state, key) {
  if (!state.projects[key]) state.projects[key] = emptyProject();
  return state.projects[key];
}

export function createStore({
  file,
  fs,
  now = () => new Date(),
  sleep = defaultSleep,
  pid = process.pid,
  lockTimeoutMs = LOCK_TIMEOUT_MS,
  staleMs = LOCK_STALE_MS,
}) {
  const lockFile = `${file}.lock`;
  let queue = Promise.resolve();
  let sequence = 0;

  async function withTransientRetry(operation) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        if (attempt >= TRANSIENT_ATTEMPTS || !TRANSIENT_CODES.has(error?.code)) throw error;
        await sleep(25 * attempt);
      }
    }
  }

  async function readState() {
    let text;
    try {
      text = await withTransientRetry(() => fs.readFile(file, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw new Error(`cannot read state file: ${error?.code ?? "error"}`);
      return { version: STATE_VERSION, projects: {} };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("state file is not valid JSON, refusing to overwrite it");
    }
    const state = { version: STATE_VERSION, projects: {} };
    for (const [key, value] of Object.entries(parsed?.projects ?? {})) {
      state.projects[key] = normalizeProject(value);
    }
    return state;
  }

  async function holdsLock(token) {
    try {
      return JSON.parse(await fs.readFile(lockFile, "utf8")).token === token;
    } catch {
      return false;
    }
  }

  async function writeFenced(state, token) {
    const temp = `${file}.${pid}.${randomSuffix()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(state, null, 2), "utf8");
    try {
      if (!(await holdsLock(token))) {
        await fs.unlink(temp).catch(() => {});
        return false;
      }
      await withTransientRetry(() => fs.rename(temp, file));
      return true;
    } catch (error) {
      await fs.unlink(temp).catch(() => {});
      throw error;
    }
  }

  async function exists(target) {
    try {
      await fs.stat(target);
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
  }

  async function ensureDirectory() {
    const parent = path.dirname(file);
    if (await exists(parent)) return;
    const grandparent = path.dirname(parent);
    if (grandparent === parent || !(await exists(grandparent))) {
      throw new Error(`state directory ${parent} does not exist and its parent ${grandparent} does not exist either, create it first`);
    }
    try {
      await fs.mkdir(parent);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }

  async function takeOverIfStale() {
    let text;
    try {
      text = await fs.readFile(lockFile, "utf8");
    } catch (error) {
      return error?.code === "ENOENT";
    }
    let lockedAt = Number.NaN;
    try {
      lockedAt = Date.parse(JSON.parse(text).at);
    } catch {
      lockedAt = Number.NaN;
    }
    try {
      if (Number.isNaN(lockedAt)) lockedAt = (await fs.stat(lockFile)).mtimeMs;
    } catch (error) {
      return error?.code === "ENOENT";
    }
    if (now().getTime() - lockedAt <= staleMs) return false;
    const parked = `${lockFile}.stale.${pid}.${randomSuffix()}`;
    try {
      await fs.rename(lockFile, parked);
    } catch (error) {
      return error?.code === "ENOENT";
    }
    let parkedText = null;
    try {
      parkedText = await fs.readFile(parked, "utf8");
    } catch {
      parkedText = null;
    }
    await fs.unlink(parked).catch(() => {});
    if (parkedText !== null && parkedText !== text) await restoreLock(parkedText);
    return true;
  }

  async function restoreLock(text) {
    try {
      const handle = await fs.open(lockFile, "wx");
      await handle.writeFile(text);
      await handle.close();
    } catch {
      return;
    }
  }

  async function acquire() {
    sequence += 1;
    const token = `${pid}-${sequence}-${randomSuffix()}`;
    const deadline = now().getTime() + lockTimeoutMs;
    let delay = 20;
    for (;;) {
      let handle = null;
      try {
        handle = await fs.open(lockFile, "wx");
      } catch (error) {
        if (!LOCK_BUSY_CODES.has(error?.code)) throw error;
      }
      if (handle !== null) {
        try {
          await handle.writeFile(JSON.stringify({ pid, at: now().toISOString(), token }));
        } catch (error) {
          await handle.close().catch(() => {});
          await fs.unlink(lockFile).catch(() => {});
          throw error;
        }
        await handle.close();
        return token;
      }
      if (await takeOverIfStale()) continue;
      if (now().getTime() >= deadline) {
        throw new Error(`timed out waiting for the state lock ${lockFile}`);
      }
      await sleep(delay);
      delay = Math.min(delay * 2, MAX_LOCK_DELAY_MS);
    }
  }

  async function release(token) {
    try {
      const held = JSON.parse(await fs.readFile(lockFile, "utf8"));
      if (held.token === token) await fs.unlink(lockFile);
    } catch {
      return;
    }
  }

  async function update(task) {
    await ensureDirectory();
    for (let attempt = 1; ; attempt++) {
      const token = await acquire();
      try {
        const state = await readState();
        const before = JSON.stringify(state);
        const result = await task(state);
        if (JSON.stringify(state) === before) return result;
        if (await writeFenced(state, token)) return result;
      } finally {
        await release(token);
      }
      if (attempt >= MAX_TRANSACTION_ATTEMPTS) {
        throw new Error(`the state lock ${lockFile} was lost repeatedly, giving up`);
      }
    }
  }

  function exclusive(task) {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }

  return { read: readState, update, exclusive, lockFile };
}
