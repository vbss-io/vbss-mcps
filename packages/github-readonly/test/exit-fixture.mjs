import { createClient } from "../src/client.js";
import { defaultSleep } from "../src/util.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { SCENARIO_NOW, SCENARIO_RANGE, SCENARIO_REPOS } from "./scenarios.js";

const hang = (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  });

const client = createClient({ token: "github_pat_11TESTTOKEN0123456789abcdef", fetchImpl: hang });
const config = { token: "t", repos: SCENARIO_REPOS, timeZone: "UTC", owner: "acme", accountProject: "platform" };

const snapshot = await collectSourceSnapshot({ client, config }, SCENARIO_RANGE, SCENARIO_NOW, { budgetMs: 200 });
const health = await collectSourceHealth({ client, config }, SCENARIO_NOW, { budgetMs: 200 });

const controller = new AbortController();
const sleeping = defaultSleep(600000, controller.signal);
controller.abort();
await sleeping;

process.stdout.write(
  JSON.stringify({
    snapshotBudgetNotes: snapshot.notes.filter((note) => /time budget exhausted/.test(note)).length,
    healthOk: health.ok,
    sleepWokeUp: true,
  })
);
