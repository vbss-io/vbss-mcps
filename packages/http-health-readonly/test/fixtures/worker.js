import fsPromises from "node:fs/promises";
import { createHistory } from "../../src/history.js";
import { createStore } from "../../src/store.js";

function build(stateDir) {
  const store = createStore({ dir: stateDir, fs: fsPromises });
  return createHistory({ store, timezone: "UTC" });
}

async function write(history, { at, count, targets }) {
  await Promise.all(
    Array.from({ length: count }, (_, index) =>
      history.record({
        target: targets[index % targets.length],
        project: "proj-a",
        at,
        status: 200,
        latencyMs: 50 + index,
        ok: true,
        errorClass: null,
        tlsExpiresAt: null,
        tlsDaysToExpiry: 30,
      })
    )
  );
}

async function read(history, { at, targets }) {
  let failures = 0;
  const start = Date.parse(at) - 3600000;
  const end = Date.parse(at) + 3600000;
  for (let iteration = 0; iteration < 10; iteration++) {
    for (const target of targets) {
      try {
        await history.readRange(target, start, end);
      } catch {
        failures += 1;
      }
    }
  }
  return failures;
}

process.on("message", async (message) => {
  if (message.type !== "round") return;
  const history = build(message.stateDir);
  let failed = 0;
  try {
    if (message.role === "writer") await write(history, message);
    else failed = await read(history, message);
  } catch {
    failed += 1;
  }
  process.send({ type: "done", round: message.round, failed });
});

process.on("disconnect", () => process.exit(0));
process.send({ type: "ready" });
