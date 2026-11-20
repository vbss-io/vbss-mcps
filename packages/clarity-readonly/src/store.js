import path from "node:path";

export const STATE_VERSION = 1;
export const MAX_HISTORY_DAYS = 1000;
export const MAX_CACHE_ENTRIES = 12;

function emptyProject() {
  return { ledger: { day: null, count: 0 }, lastCollectedDay: null, lastAttempt: null, history: {}, cache: {} };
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
    lastAttempt: raw.lastAttempt && typeof raw.lastAttempt === "object" ? raw.lastAttempt : null,
    history: raw.history && typeof raw.history === "object" ? raw.history : {},
    cache: raw.cache && typeof raw.cache === "object" ? raw.cache : {},
  };
}

const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 4;

async function renameWithRetry(fs, from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (attempt >= RENAME_ATTEMPTS || !TRANSIENT_RENAME_CODES.has(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
}

export function createStore({ file, fs }) {
  let state = null;
  let queue = Promise.resolve();

  async function load() {
    if (state !== null) return state;
    let text;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw new Error(`cannot read state file: ${error?.code ?? "error"}`);
      state = { version: STATE_VERSION, projects: {} };
      return state;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("state file is not valid JSON, refusing to overwrite it");
    }
    state = { version: STATE_VERSION, projects: {} };
    for (const [key, value] of Object.entries(parsed?.projects ?? {})) {
      state.projects[key] = normalizeProject(value);
    }
    return state;
  }

  async function project(key) {
    const current = await load();
    if (!current.projects[key]) current.projects[key] = emptyProject();
    return current.projects[key];
  }

  async function save() {
    const current = await load();
    const temp = `${file}.tmp`;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(temp, JSON.stringify(current, null, 2), "utf8");
    await renameWithRetry(fs, temp, file);
  }

  function exclusive(task) {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  }

  return { project, save, exclusive };
}
