import { randomBytes } from "node:crypto";
import path from "node:path";
import { SafeError, systemCode } from "./util.js";

export const MAX_STATE_FILE_CHARS = 5000000;

const TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const TRANSIENT_ATTEMPTS = 4;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomSuffix() {
  return randomBytes(4).toString("hex");
}

export function createStore({ dir, fs, sleep = defaultSleep, pid = process.pid }) {
  const root = dir.replace(/[\\/]+$/, "");
  const abs = (relative) => `${root}/${relative}`;
  const parentOf = (target) => target.slice(0, target.lastIndexOf("/"));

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

  async function exists(target) {
    try {
      await fs.stat(target);
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
  }

  async function ensureRoot() {
    if (await exists(root)) return;
    const parent = path.dirname(root);
    if (!(await exists(parent))) {
      throw new SafeError(`state directory ${root} does not exist and its parent ${parent} does not exist either, create the parent first`);
    }
    try {
      await fs.mkdir(root);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }

  async function openExclusive(target) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fs.open(target, "wx");
      } catch (error) {
        if (error?.code === "EEXIST") return null;
        if (attempt >= TRANSIENT_ATTEMPTS || !TRANSIENT_CODES.has(error?.code)) throw error;
        await sleep(25 * attempt);
      }
    }
  }

  async function createExclusive(relative, content = "") {
    const target = abs(relative);
    await fs.mkdir(parentOf(target), { recursive: true });
    const handle = await openExclusive(target);
    if (handle === null) return false;
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    return true;
  }

  async function readFileText(target) {
    try {
      return await withTransientRetry(() => fs.readFile(target, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw new SafeError(`cannot read state file: ${systemCode(error) ?? "error"}`);
    }
  }

  const readText = (relative) => readFileText(abs(relative));

  async function readJson(relative) {
    const text = await readText(relative);
    if (text === null || text.length > MAX_STATE_FILE_CHARS) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  async function writeJson(relative, value) {
    const target = abs(relative);
    const temp = `${target}.${pid}.${randomSuffix()}.tmp`;
    await fs.mkdir(parentOf(target), { recursive: true });
    await fs.writeFile(temp, JSON.stringify(value, null, 2), "utf8");
    try {
      await withTransientRetry(() => fs.rename(temp, target));
    } catch (error) {
      await fs.unlink(temp).catch(() => {});
      throw error;
    }
  }

  async function list(relative) {
    try {
      const names = await fs.readdir(relative === "" ? root : abs(relative));
      return names.filter((name) => !name.endsWith(".tmp"));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  }

  async function unlink(relative) {
    try {
      await fs.unlink(abs(relative));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }

  async function removeTree(relative) {
    await fs.rm(abs(relative), { recursive: true, force: true });
  }

  async function mtimeMs(relative) {
    try {
      return (await fs.stat(abs(relative))).mtimeMs;
    } catch {
      return null;
    }
  }

  return {
    root,
    ensureRoot,
    createExclusive,
    readText,
    readJson,
    writeJson,
    list,
    unlink,
    removeTree,
    mtimeMs,
  };
}
