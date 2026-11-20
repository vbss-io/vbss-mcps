import fsPromises from "node:fs/promises";
import { createClient } from "../../src/client.js";
import { createService } from "../../src/insights.js";
import { collectSourceHealth, collectSourceSnapshot } from "../../src/source.js";
import { createState } from "../../src/state.js";
import { createStore } from "../../src/store.js";
import { devicePayload, totalsPayload } from "../helpers.js";

const entry = { key: "indigo", project: "alpha", token: "worker-token-1234567890" };

function buildRound({ stateDir, budget }) {
  const config = { projects: [entry], stateDir, legacyFile: null, timezone: "UTC", dailyBudget: budget, tokens: [entry.token] };
  const counter = { calls: 0 };
  const fetchImpl = async (url) => {
    counter.calls += 1;
    const dimension = new URL(url).searchParams.get("dimension1");
    return new Response(JSON.stringify(dimension === "Device" ? devicePayload() : totalsPayload()), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const store = createStore({ dir: stateDir, fs: fsPromises });
  const state = createState({ store, config });
  const service = createService({ config, state, clients: { [entry.key]: createClient({ token: entry.token, fetchImpl }) } });
  return { config, counter, service };
}

async function runRole(role, { config, counter, service }) {
  const outcome = { collection: null, refused: 0, failed: 0 };
  try {
    if (role === "live") {
      for (let index = 0; index < 3; index++) {
        try {
          await service.fetchInsights(entry, { numOfDays: 2, dimensions: [] }, { allowCache: false });
        } catch (error) {
          if (error.name === "BudgetExceededError") outcome.refused += 1;
          else outcome.failed += 1;
        }
      }
    } else {
      outcome.collection = (await service.collectDaily(entry)).status;
      if (role === "snapshot") await collectSourceSnapshot({ service, config }, { from: "2026-01-01", to: "2026-12-31" });
      else await collectSourceHealth({ service, config });
    }
  } catch {
    outcome.failed += 1;
  }
  return { ...outcome, calls: counter.calls };
}

process.on("message", async (message) => {
  if (message.type !== "round") return;
  const result = await runRole(message.role, buildRound(message));
  process.send({ type: "done", round: message.round, ...result });
});

process.on("disconnect", () => process.exit(0));
process.send({ type: "ready" });
