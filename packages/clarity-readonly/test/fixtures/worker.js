import fsPromises from "node:fs/promises";
import { createClient } from "../../src/client.js";
import { createService } from "../../src/insights.js";
import { createStore } from "../../src/store.js";
import { devicePayload, totalsPayload } from "../helpers.js";

const { stateFile, budget, attempts } = JSON.parse(process.env.WORKER_CONFIG);
const entry = { key: "indigo", project: "alpha", token: "worker-token-1234567890" };
const config = { projects: [entry], stateFile, timezone: "UTC", dailyBudget: budget, tokens: [entry.token] };

let calls = 0;
const fetchImpl = async (url) => {
  calls += 1;
  const dimension = new URL(url).searchParams.get("dimension1");
  return new Response(JSON.stringify(dimension === "Device" ? devicePayload() : totalsPayload()), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

const store = createStore({ file: stateFile, fs: fsPromises });
const service = createService({
  config,
  store,
  clients: { [entry.key]: createClient({ token: entry.token, fetchImpl }) },
});

process.on("message", async (message) => {
  if (message !== "go") return;
  const outcome = { collection: null, refused: 0, failed: 0 };
  try {
    outcome.collection = (await service.collectDaily(entry)).status;
    for (let index = 0; index < attempts; index++) {
      try {
        await service.fetchInsights(entry, { numOfDays: 2, dimensions: [] }, { allowCache: false });
      } catch (error) {
        if (error.name === "BudgetExceededError") outcome.refused += 1;
        else outcome.failed += 1;
      }
    }
  } catch {
    outcome.failed += 1;
  }
  process.send({ type: "done", calls, ...outcome }, () => process.exit(0));
});

process.send({ type: "ready" });
