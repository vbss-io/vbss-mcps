import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const NOW = new Date("2026-11-18T12:00:00Z");

export async function makeTempDir(prefix = "ldr-") {
  return realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
}

export async function removeDir(dir) {
  await rm(dir, { recursive: true, force: true });
}

export async function writeTree(dir, files) {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(dir, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

export function dataset(overrides = {}) {
  return {
    name: "ledger",
    files: "ledger/*.csv",
    format: "csv",
    decimal: ".",
    dateField: "date",
    dateFormat: "YYYY-MM-DD",
    valueField: "amount",
    unit: "USD",
    dimensions: ["category"],
    metric: "spend",
    ...overrides,
  };
}

export async function makeSource(files, datasets = [dataset()]) {
  const dir = await makeTempDir();
  await writeTree(dir, files);
  await writeTree(dir, { "local-data.config.json": JSON.stringify({ datasets }) });
  return { dir, env: { LOCAL_DATA_DIR: dir } };
}

export function makeFakeServer() {
  const tools = new Map();
  return {
    tools,
    tool(name, description, schema, handler) {
      tools.set(name, { description, schema, handler });
    },
    async call(name, args = {}) {
      return tools.get(name).handler(args);
    },
  };
}

export function parseText(result) {
  return JSON.parse(result.content[0].text);
}

export const LEDGER_CSV = [
  "date,category,amount",
  "2026-08-10,food,10.50",
  "2026-08-20,food,4.50",
  "2026-08-21,rent,100",
  "2026-09-05,food,20",
  "2026-10-30,rent,100",
  "2026-11-02,food,7",
  "2026-11-17,food,3",
].join("\n");
