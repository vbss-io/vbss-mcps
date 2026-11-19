import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, readdir, stat, utimes } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { registerTools } from "../src/tools.js";
import { LEDGER_CSV, NOW, makeFakeServer, makeSource, makeTempDir, parseText, removeDir, writeTree } from "./helpers.js";

const INDEX = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.js");

async function fixture(files = { "ledger/a.csv": LEDGER_CSV, "notes.txt": "n" }, datasets) {
  const made = await makeSource(files, datasets);
  const server = makeFakeServer();
  registerTools(server, { env: made.env, now: () => NOW });
  return { ...made, server };
}

test("registerTools exposes the four tools with the expected input schemas", async () => {
  const { dir, server } = await fixture();
  try {
    assert.deepEqual([...server.tools.keys()], ["list_files", "read_rows", "source_health", "source_snapshot"]);
    assert.deepEqual(Object.keys(server.tools.get("read_rows").schema), ["dataset", "from", "to", "limit"]);
    assert.deepEqual(Object.keys(server.tools.get("source_snapshot").schema), ["from", "to"]);
    assert.deepEqual(server.tools.get("source_health").schema, {});
    const limit = server.tools.get("read_rows").schema.limit;
    assert.equal(limit.parse(undefined), 100);
    assert.equal(limit.safeParse(0).success, false);
    assert.equal(limit.safeParse(1001).success, false);
    assert.ok(z.object(server.tools.get("source_snapshot").schema).safeParse({ from: "a", to: "b" }).success);
  } finally {
    await removeDir(dir);
  }
});

test("list_files lists files with their datasets and filters by dataset", async () => {
  const { dir, server } = await fixture();
  try {
    const all = parseText(await server.call("list_files"));
    assert.equal(all.directory, dir);
    assert.equal(all.fileCount, 2);
    assert.equal(all.truncated, false);
    assert.deepEqual(all.rejected, []);
    const ledger = all.files.find((file) => file.path === "ledger/a.csv");
    assert.deepEqual(ledger.datasets, ["ledger"]);
    assert.equal(ledger.bytes, Buffer.byteLength(LEDGER_CSV));
    assert.match(ledger.modifiedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(all.files.find((file) => file.path === "notes.txt").datasets, []);
    const only = parseText(await server.call("list_files", { dataset: "ledger" }));
    assert.deepEqual(only.files.map((file) => file.path), ["ledger/a.csv"]);
    const unknown = await server.call("list_files", { dataset: "nope" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /unknown dataset "nope". Known: ledger/);
  } finally {
    await removeDir(dir);
  }
});

test("list_files works without a mapping but refuses a missing directory", async () => {
  const dir = await makeTempDir();
  try {
    await writeTree(dir, { "a.csv": "x" });
    const server = makeFakeServer();
    registerTools(server, { env: { LOCAL_DATA_DIR: dir } });
    const listing = parseText(await server.call("list_files"));
    assert.deepEqual(listing.files.map((file) => [file.path, file.datasets]), [["a.csv", []]]);
    const filtered = await server.call("list_files", { dataset: "x" });
    assert.equal(filtered.isError, true);
    assert.match(filtered.content[0].text, /source is not ready: mapping file not found/);

    const broken = makeFakeServer();
    registerTools(broken, { env: { LOCAL_DATA_DIR: path.join(dir, "nope") } });
    const result = await broken.call("list_files");
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^Error: source is not ready: LOCAL_DATA_DIR does not exist/);
  } finally {
    await removeDir(dir);
  }
});

test("read_rows returns normalized rows with date filtering, ordering and limit", async () => {
  const { dir, server } = await fixture();
  try {
    const all = parseText(await server.call("read_rows", { dataset: "ledger" }));
    assert.equal(all.dataset, "ledger");
    assert.equal(all.metric, "spend");
    assert.equal(all.unit, "USD");
    assert.equal(all.rowCount, 7);
    assert.equal(all.returned, 7);
    assert.equal(all.truncated, false);
    assert.deepEqual(all.rows[0], { file: "ledger/a.csv", row: 1, date: "2026-08-10", value: 10.5, dimensions: { category: "food" } });
    const dates = all.rows.map((row) => row.date);
    assert.deepEqual(dates, [...dates].sort());

    const ranged = parseText(await server.call("read_rows", { dataset: "ledger", from: "2026-09-01", to: "2026-10-31" }));
    assert.deepEqual(ranged.rows.map((row) => row.date), ["2026-09-05", "2026-10-30"]);
    const fromOnly = parseText(await server.call("read_rows", { dataset: "ledger", from: "2026-11-01" }));
    assert.equal(fromOnly.rowCount, 2);
    const toOnly = parseText(await server.call("read_rows", { dataset: "ledger", to: "2026-08-20" }));
    assert.equal(toOnly.rowCount, 2);

    const limited = parseText(await server.call("read_rows", { dataset: "ledger", limit: 2 }));
    assert.equal(limited.rowCount, 7);
    assert.equal(limited.returned, 2);
    assert.equal(limited.truncated, true);
    const clamped = parseText(await server.call("read_rows", { dataset: "ledger", limit: 5000 }));
    assert.equal(clamped.returned, 7);
    const floor = parseText(await server.call("read_rows", { dataset: "ledger", limit: 0 }));
    assert.equal(floor.returned, 1);
  } finally {
    await removeDir(dir);
  }
});

test("read_rows reports unknown datasets, bad dates and an unusable source as tool errors", async () => {
  const { dir, server } = await fixture();
  try {
    const unknown = await server.call("read_rows", { dataset: "nope" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.content[0].text, /unknown dataset "nope"/);
    const bad = await server.call("read_rows", { dataset: "ledger", from: "yesterday" });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /invalid from date/);
  } finally {
    await removeDir(dir);
  }
  const empty = makeFakeServer();
  registerTools(empty, { env: {} });
  const result = await empty.call("read_rows", { dataset: "ledger" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /LOCAL_DATA_DIR is not set/);
});

test("source_health and source_snapshot tools return the contract documents as JSON text", async () => {
  const { dir, server } = await fixture();
  try {
    const health = parseText(await server.call("source_health"));
    assert.equal(health.contractVersion, 1);
    assert.equal(health.checkedAt, NOW.toISOString());
    assert.equal(health.ok, true);
    assert.deepEqual(health.problems, []);
    const snapshot = parseText(await server.call("source_snapshot", { from: "2026-10-01", to: "2026-11-18" }));
    assert.equal(snapshot.contractVersion, 1);
    assert.equal(snapshot.generatedAt, NOW.toISOString());
    assert.equal(snapshot.series.length, 2);
    const failure = await server.call("source_snapshot", { from: "2026-12-01", to: "2026-11-18" });
    assert.equal(failure.isError, true);
    assert.match(failure.content[0].text, /from must not be after to/);
  } finally {
    await removeDir(dir);
  }
});

test("tools default to the real clock and environment when no options are given", async () => {
  const server = makeFakeServer();
  const previous = process.env.LOCAL_DATA_DIR;
  delete process.env.LOCAL_DATA_DIR;
  try {
    registerTools(server);
    const health = parseText(await server.call("source_health"));
    assert.equal(health.ok, false);
    assert.deepEqual(health.problems, ["LOCAL_DATA_DIR is not set"]);
    assert.ok(Math.abs(Date.parse(health.checkedAt) - Date.now()) < 60000);
    const snapshot = await server.call("source_snapshot", { from: "2026-01-01", to: "2026-02-01" });
    assert.equal(snapshot.isError, true);
  } finally {
    if (previous !== undefined) process.env.LOCAL_DATA_DIR = previous;
  }
});

async function snapshotTree(dir) {
  const result = [];
  const visit = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(full);
      else result.push([path.relative(dir, full), (await readFile(full)).toString("base64"), (await stat(full)).mtimeMs]);
    }
  };
  await visit(dir);
  return result.sort(([a], [b]) => (a < b ? -1 : 1));
}

test("running every tool never changes the data directory", async () => {
  const { dir, server } = await fixture();
  try {
    await utimes(path.join(dir, "ledger", "a.csv"), new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    const before = await snapshotTree(dir);
    await server.call("list_files");
    await server.call("read_rows", { dataset: "ledger" });
    await server.call("source_health");
    await server.call("source_snapshot", { from: "2026-08-01", to: "2026-11-18" });
    assert.deepEqual(await snapshotTree(dir), before);
  } finally {
    await removeDir(dir);
  }
});

function rpc(child, message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function collect(child, count) {
  return new Promise((resolve, reject) => {
    const messages = [];
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("no reply from the stdio server")), 15000);
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) messages.push(JSON.parse(line));
        if (messages.length >= count) {
          clearTimeout(timer);
          resolve(messages);
        }
      }
    });
    child.on("error", reject);
  });
}

test("the stdio server answers initialize and tools/list and calls a tool", async () => {
  const { dir } = await fixture();
  const child = spawn(process.execPath, [INDEX], {
    env: { ...process.env, LOCAL_DATA_DIR: dir },
    stdio: ["pipe", "pipe", "inherit"],
  });
  try {
    const replies = collect(child, 3);
    rpc(child, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    });
    rpc(child, { jsonrpc: "2.0", method: "notifications/initialized" });
    rpc(child, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    rpc(child, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "source_health", arguments: {} } });
    const messages = await replies;
    const byId = new Map(messages.map((message) => [message.id, message]));
    assert.equal(byId.get(1).result.serverInfo.name, "Local Data Readonly MCP");
    assert.deepEqual(byId.get(2).result.tools.map((tool) => tool.name).sort(), ["list_files", "read_rows", "source_health", "source_snapshot"]);
    const health = JSON.parse(byId.get(3).result.content[0].text);
    assert.equal(health.contractVersion, 1);
    assert.equal(health.details.dataDir, dir);
  } finally {
    child.kill();
    await removeDir(dir);
  }
});
