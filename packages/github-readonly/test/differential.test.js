import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createClient } from "../src/client.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { runScenarios } from "./scenarios.js";

const GOLDEN = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./fixtures/main-golden.json", import.meta.url)), "utf8"));

test("differential: health and snapshot equal the output recorded from main for the same fake HTTP inputs", async () => {
  const output = await runScenarios({ createClient, collectSourceHealth, collectSourceSnapshot });
  assert.deepEqual(Object.keys(output), Object.keys(GOLDEN));
  for (const name of Object.keys(GOLDEN)) {
    assert.deepEqual(JSON.parse(JSON.stringify(output[name])), GOLDEN[name], name);
  }
});
