import { promises as nodeFs } from "node:fs";
import { dirname } from "node:path";

export const MAX_HISTORY_DAYS = 1000;
const TOTAL_FIELDS = ["followers", "likes", "videos"];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function codeOf(error) {
  return error?.code ?? "unknown";
}

export function createStateStore({ path, fs = nodeFs, maxHistoryDays = MAX_HISTORY_DAYS }) {
  let chain = Promise.resolve();

  async function read() {
    let text;
    try {
      text = await fs.readFile(path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return { version: 1, accounts: {} };
      throw new Error(`failed to read the state file (${codeOf(error)})`);
    }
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

  async function write(state) {
    const temporary = `${path}.tmp`;
    try {
      try {
        await fs.mkdir(dirname(path));
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      await fs.writeFile(temporary, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
      await fs.rename(temporary, path);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      throw new Error(`failed to write the state file (${codeOf(error)}), a rotated refresh token may be lost: run the auth helper again if the credential reports expired`);
    }
  }

  function update(mutator) {
    const run = chain.then(async () => {
      const state = await read();
      const changed = mutator(state) === true;
      if (changed) await write(state);
      return changed;
    });
    chain = run.catch(() => {});
    return run;
  }

  async function getAccount(key) {
    const state = await read();
    return isObject(state.accounts[key]) ? state.accounts[key] : null;
  }

  function saveTokens(key, tokens) {
    return update((state) => {
      const current = isObject(state.accounts[key]) ? state.accounts[key] : {};
      state.accounts[key] = { ...current, ...tokens };
      return true;
    });
  }

  function recordTotals(key, day, totals) {
    return update((state) => {
      const current = isObject(state.accounts[key]) ? state.accounts[key] : {};
      const history = isObject(current.history) ? current.history : {};
      const previous = history[day];
      const next = Object.fromEntries(TOTAL_FIELDS.map((field) => [field, totals[field]]));
      if (previous !== undefined && TOTAL_FIELDS.every((field) => previous[field] === next[field])) return false;
      history[day] = next;
      const kept = Object.keys(history).sort();
      for (const old of kept.slice(0, Math.max(0, kept.length - maxHistoryDays))) {
        delete history[old];
      }
      state.accounts[key] = { ...current, history };
      return true;
    });
  }

  async function getHistory(key) {
    const account = await getAccount(key);
    return isObject(account?.history) ? account.history : {};
  }

  return { read, getAccount, getHistory, saveTokens, recordTotals };
}
