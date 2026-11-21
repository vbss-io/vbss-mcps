import { randomBytes } from "node:crypto";
import path from "node:path";
import fsPromises from "node:fs/promises";
import { countOrNull, tokenRowOf } from "./schemas.js";
import { SafeError, defaultSleep, isValidDay } from "./util.js";

export const HISTORY_CAP_DAYS = 1000;
export const WAIT_MS = 10000;
export const ORPHAN_MS = 2 * 60000;
export const TRANSIENT_ATTEMPTS = 6;
export const DAMAGE_GRACE_MS = 30000;
const READ_ATTEMPTS = 4;

const TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.json$/;
const SEQ_FILE = /^(\d{6})\.json$/;
const TOTAL_FIELDS = ["followers", "likes", "videos"];

function codeOf(error) {
  return typeof error?.code === "string" && /^[A-Z0-9_]{1,20}$/.test(error.code) ? error.code : "unknown error";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function totalsOf(row) {
  return Object.fromEntries(TOTAL_FIELDS.map((field) => [field, countOrNull(row[field])]));
}

export function seqName(seq) {
  return String(seq).padStart(6, "0");
}

export function createStore({
  dir,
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
      if (error?.code !== "EEXIST") throw new SafeError(`state directory could not be used: ${codeOf(error)}`);
    }
    made.add(target);
  }

  async function ensureParent(rel) {
    await makeDirectory(dir);
    let current = dir;
    for (const part of rel.split("/").slice(0, -1)) {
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
      throw new SafeError(`state file could not be created: ${codeOf(error)}`);
    }
    try {
      await handle.writeFile(JSON.stringify(data));
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.rm(abs(rel), { force: true }).catch(() => {});
      throw new SafeError(`state file could not be created: ${codeOf(error)}`);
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
      throw new SafeError(`state file could not be written: ${codeOf(error)}`);
    }
  }

  async function readJsonRaw(rel) {
    let raw;
    try {
      raw = await retryTransient(() => fs.readFile(abs(rel), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT" || TRANSIENT_CODES.has(error?.code)) return null;
      throw new SafeError(`state file could not be read: ${codeOf(error)}`);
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
      throw new SafeError(`state directory could not be read: ${codeOf(error)}`);
    }
  }

  async function ageRaw(rel) {
    try {
      return Math.max(0, now() - (await fs.stat(abs(rel))).mtimeMs);
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw new SafeError(`state file could not be read: ${codeOf(error)}`);
    }
  }

  async function seqsRaw(key) {
    return (await listRaw(`tokens/${key}`))
      .map((name) => SEQ_FILE.exec(name)?.[1])
      .filter(Boolean)
      .map(Number)
      .sort((a, b) => b - a);
  }

  async function createTokenRaw(key, fields) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const next = Math.max(0, ...(await seqsRaw(key))) + 1;
      if (await exclusiveRaw(`tokens/${key}/${seqName(next)}.json`, fields)) return next;
    }
    throw new SafeError("state file could not be created: token sequence is busy");
  }

  async function createTokenAtRaw(key, seq, fields) {
    const rel = `tokens/${key}/${seqName(seq)}.json`;
    if (await exclusiveRaw(rel, fields)) return true;
    const age = await ageRaw(rel);
    if (age === null || age < ORPHAN_MS || (await readJsonRaw(rel)) !== null) return false;
    await fs.rm(abs(rel), { force: true }).catch(() => {});
    return exclusiveRaw(rel, fields);
  }

  async function waitFor(check, limitMs = WAIT_MS) {
    const deadline = now() + limitMs;
    let delay = 25;
    for (let round = 0; round < 400; round++) {
      const value = await check();
      if (value) return value;
      if (now() >= deadline) return null;
      await sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
    return null;
  }

  function guarded(fn) {
    return async (...args) => {
      if (ready === null) {
        ready = makeDirectory(dir).catch((error) => {
          ready = null;
          throw error;
        });
      }
      await ready;
      return fn(...args);
    };
  }

  async function prune(rel, cap) {
    const names = await listRaw(rel);
    if (names.length <= cap) return;
    for (const name of [...names].sort().slice(0, names.length - cap)) {
      await fs.rm(abs(`${rel}/${name}`), { force: true }).catch(() => {});
    }
  }

  const recordTotals = guarded(async (key, day, totals) => {
    const row = totalsOf(totals);
    const existing = await readJsonRaw(`history/${key}/${day}.json`);
    if (isObject(existing) && TOTAL_FIELDS.every((field) => totalsOf(existing)[field] === row[field])) return false;
    await writeJsonRaw(`history/${key}/${day}.json`, row);
    await prune(`history/${key}`, HISTORY_CAP_DAYS);
    return true;
  });

  const historyDays = guarded(async (key) =>
    (await listRaw(`history/${key}`))
      .map((name) => DAY_FILE.exec(name)?.[1])
      .filter(isValidDay)
      .sort()
  );

  const readHistory = guarded(async (key, days) => {
    const history = {};
    for (const day of days) {
      const row = await readJsonRaw(`history/${key}/${day}.json`);
      if (isObject(row)) history[day] = totalsOf(row);
    }
    return history;
  });

  async function readTokenFile(rel) {
    let raw;
    try {
      raw = await retryTransient(() => fs.readFile(abs(rel), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return { status: "missing" };
      if (TRANSIENT_CODES.has(error?.code)) return { status: "unreadable" };
      throw new SafeError(`state file could not be read: ${codeOf(error)}`);
    }
    if (raw.trim() === "") return { status: "unreadable" };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: "unreadable" };
    }
    const row = tokenRowOf(parsed);
    return row === null ? { status: "invalid" } : { status: "ok", row };
  }

  const inspectToken = guarded(async (key, seq) => {
    const rel = `tokens/${key}/${seqName(seq)}.json`;
    let result = { status: "missing" };
    for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
      result = await readTokenFile(rel);
      if (result.status !== "unreadable") break;
      if (attempt + 1 < READ_ATTEMPTS) await sleep(10 * 2 ** attempt);
    }
    if (result.status === "ok") return result;
    if (result.status === "missing") return { status: "missing" };
    if (result.status === "invalid") return { status: "damaged" };
    const age = await ageRaw(rel);
    if (age === null) return { status: "missing" };
    return { status: age < DAMAGE_GRACE_MS ? "pending" : "damaged" };
  });

  const readToken = async (key, seq) => {
    const result = await inspectToken(key, seq);
    return result.status === "ok" ? result.row : null;
  };

  return {
    dir,
    now,
    sleep,
    exclusive: guarded(exclusiveRaw),
    writeJson: guarded(writeJsonRaw),
    readJson: guarded(readJsonRaw),
    list: guarded(listRaw),
    ageMs: guarded(ageRaw),
    remove: guarded(async (rel) => {
      await fs.rm(abs(rel), { force: true }).catch(() => {});
    }),
    waitFor,
    recordTotals,
    historyDays,
    readHistory,
    listSeqs: guarded(seqsRaw),
    readToken,
    inspectToken,
    createToken: guarded(createTokenRaw),
    createTokenAt: guarded(createTokenAtRaw),
  };
}
