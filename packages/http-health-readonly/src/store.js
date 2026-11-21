import path from "node:path";

const TRANSIENT_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const TRANSIENT_ATTEMPTS = 4;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createStore({ dir, fs, sleep = defaultSleep }) {
  const root = dir.replace(/[\\/]+$/, "");
  const abs = (relative) => `${root}/${relative}`;

  async function withTransientRetry(operation, passthrough = []) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        if (passthrough.includes(error?.code)) throw error;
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
      throw new Error(`state directory ${root} does not exist and its parent ${parent} does not exist either, create the parent first`);
    }
    try {
      await fs.mkdir(root);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }

  async function createExclusive(relative, content) {
    const target = abs(relative);
    await fs.mkdir(target.slice(0, target.lastIndexOf("/")), { recursive: true });
    let handle;
    try {
      handle = await withTransientRetry(() => fs.open(target, "wx"), ["EEXIST"]);
    } catch (error) {
      if (error?.code === "EEXIST") return false;
      throw error;
    }
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    return true;
  }

  async function readJson(relative) {
    let text;
    try {
      text = await withTransientRetry(() => fs.readFile(abs(relative), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw new Error(`cannot read state file: ${error?.code ?? "error"}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  async function list(relative) {
    try {
      return await fs.readdir(abs(relative));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  }

  async function removeTree(relative) {
    await fs.rm(abs(relative), { recursive: true, force: true });
  }

  return { root, ensureRoot, createExclusive, readJson, list, removeTree };
}
