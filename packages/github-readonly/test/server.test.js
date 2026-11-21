import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "../src/server.js";
import { json } from "./helpers.js";

test("createServer fails fast on missing configuration", () => {
  assert.throws(() => createServer({ env: { GITHUB_REPOS: "acme/web:alpha" } }), /GITHUB_TOKEN/);
  assert.throws(() => createServer({ env: { GITHUB_TOKEN: "tok" } }), /GITHUB_REPOS/);
});

test("createServer builds an MCP server with the injected fetch", () => {
  const server = createServer({
    env: { GITHUB_TOKEN: "tok-123456", GITHUB_REPOS: "acme/web:alpha" },
    fetchImpl: async () => json({}),
    now: () => new Date("2026-11-18T12:00:00Z"),
    sleep: async () => {},
  });
  assert.equal(typeof server.connect, "function");
});
