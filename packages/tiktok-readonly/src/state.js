import { randomUUID } from "node:crypto";
import { promises as nodeFs } from "node:fs";
import { dirname } from "node:path";
import { defaultSleep } from "./util.js";

export const MAX_HISTORY_DAYS = 1000;
export const LOCK_TIMEOUT_MS = 15000;
export const LOCK_STALE_MS = 60000;
export const RENAME_RETRIES = 5;

const TOTAL_FIELDS = ["followers", "likes", "videos"];
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function codeOf(error) {
  return error?.code ?? "unknown";
}

export function createStateStore({
  path,
  fs = nodeFs,
  maxHistoryDays = MAX_HISTORY_DAYS,
  now = Date.now,
  sleep = defaultSleep,
  lockTimeoutMs = LOCK_TIMEOUT_MS,
  lockStaleMs = LOCK_STALE_MS,
}) {
  const lockPath = `${path}.lock`;
  const temporary = `${path}.tmp`;
  let chain = Promise.resolve();

  function parseState(text) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("the state file is not valid JSON, refusing to overwrite it");
    }
    if (!isObject(parsed) || !isObject(parsed.accounts)) {
      throw new Error("the state file has an unexpected shape, refusing to overwrite it");
    }
    return parsed;
  }

  async function read() {
    let text;
    try {
      text = await fs.readFile(path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return { version: 1, accounts: {} };
      throw new Error(`failed to read the state file (${codeOf(error)})`);
    }
    return parseState(text);
  }

  async function renameWithRetry() {
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(temporary, path);
        return;
      } catch (error) {
        if (!RENAME_RETRY_CODES.has(error?.code) || attempt >= RENAME_RETRIES) throw error;
        await sleep(50 * 2 ** attempt);
      }
    }
  }

  function keptMessage(error) {
    return `failed to replace the state file (${codeOf(error)}): the new state, including any rotated refresh token, was kept in ${temporary}; it is applied on the next write, or rename it over ${path}`;
  }

  async function write(state) {
    try {
      try {
        await fs.mkdir(dirname(path));
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      await fs.writeFile(temporary, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw new Error(`failed to write the state file (${codeOf(error)}), a rotated refresh token may be lost: run the auth helper again if the credential reports expired`);
    }
    try {
      await renameWithRetry();
    } catch (error) {
      throw new Error(keptMessage(error));
    }
  }

  async function recover() {
    let text;
    try {
      text = await fs.readFile(temporary, "utf8");
    } catch {
      return;
    }
    try {
      parseState(text);
    } catch {
      await fs.rm(temporary, { force: true }).catch(() => {});
      return;
    }
    try {
      await renameWithRetry();
    } catch (error) {
      throw new Error(keptMessage(error));
    }
  }

  async function lockAge(held) {
    let at = null;
    try {
      at = JSON.parse(held).at;
    } catch {
      at = null;
    }
    return Number.isFinite(at) ? now() - at : statAge();
  }

  async function statAge() {
    try {
      return now() - (await fs.stat(lockPath)).mtimeMs;
    } catch {
      return 0;
    }
  }

  async function takeOverIfStale() {
    let held;
    try {
      held = await fs.readFile(lockPath, "utf8");
    } catch (error) {
      return error?.code === "ENOENT";
    }
    if ((await lockAge(held)) < lockStaleMs) return false;
    try {
      if ((await fs.readFile(lockPath, "utf8")) !== held) return true;
    } catch {
      return true;
    }
    await fs.rm(lockPath, { force: true });
    return true;
  }

  async function acquire() {
    const owner = randomUUID();
    const deadline = now() + lockTimeoutMs;
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, at: now(), owner }), { encoding: "utf8", flag: "wx", mode: 0o600 });
        return owner;
      } catch (error) {
        if (error?.code !== "EEXIST") throw new Error(`failed to take the state file lock (${codeOf(error)})`);
      }
      if (await takeOverIfStale()) continue;
      if (now() >= deadline) {
        throw new Error(`timed out after ${lockTimeoutMs / 1000} s waiting for the state file lock ${lockPath}: another process holds it; if no MCP server or auth helper is running, delete that file`);
      }
      await sleep(Math.min(500, 25 * 2 ** Math.min(attempt, 5)));
    }
  }

  async function release(owner) {
    const held = await fs.readFile(lockPath, "utf8").catch(() => "");
    if (held.includes(owner)) await fs.rm(lockPath, { force: true }).catch(() => {});
  }

  function exclusive(task) {
    const run = chain.then(async () => {
      const owner = await acquire();
      try {
        await recover();
        return await task();
      } finally {
        await release(owner);
      }
    });
    chain = run.catch(() => {});
    return run;
  }

  function mutate(task) {
    return exclusive(async () => {
      const state = await read();
      const outcome = await task(state);
      if (outcome?.changed === true) await write(state);
      return outcome?.value;
    });
  }

  async function getAccount(key) {
    const state = await read();
    return isObject(state.accounts[key]) ? state.accounts[key] : null;
  }

  function saveTokens(key, tokens) {
    return mutate(async (state) => {
      const current = isObject(state.accounts[key]) ? state.accounts[key] : {};
      state.accounts[key] = { ...current, ...tokens };
      return { changed: true, value: true };
    });
  }

  function recordTotals(key, day, totals) {
    return mutate(async (state) => {
      const current = isObject(state.accounts[key]) ? state.accounts[key] : {};
      const history = isObject(current.history) ? current.history : {};
      const previous = history[day];
      const next = Object.fromEntries(TOTAL_FIELDS.map((field) => [field, totals[field]]));
      if (previous !== undefined && TOTAL_FIELDS.every((field) => previous[field] === next[field])) {
        return { changed: false, value: false };
      }
      history[day] = next;
      const kept = Object.keys(history).sort();
      for (const old of kept.slice(0, Math.max(0, kept.length - maxHistoryDays))) {
        delete history[old];
      }
      state.accounts[key] = { ...current, history };
      return { changed: true, value: true };
    });
  }

  async function getHistory(key) {
    const account = await getAccount(key);
    return isObject(account?.history) ? account.history : {};
  }

  return { read, getAccount, getHistory, saveTokens, recordTotals, mutate };
}
