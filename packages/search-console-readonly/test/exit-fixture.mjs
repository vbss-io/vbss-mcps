import { SCOPE } from "../src/config.js";
import { createTokenProvider, TOKEN_URL } from "../src/google-auth.js";
import { createGoogleClient, defaultSleep } from "../src/http.js";
import { collectSourceHealth, collectSourceSnapshot } from "../src/source.js";
import { jsonResponse, serviceAccountText } from "./helpers.js";
import { SCENARIO_RANGE, SCENARIO_START, scenarioConfig } from "./scenarios.js";

const now = () => new Date(SCENARIO_START);

const fetchImpl = (url, init) => {
  if (url === TOKEN_URL) return Promise.resolve(jsonResponse(200, { access_token: "ya29.fixture-token-0001", expires_in: 3600 }));
  return new Promise((_resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
  });
};

const auth = createTokenProvider({
  credentialsPath: "/fake/service-account.json",
  scope: SCOPE,
  fetchImpl,
  now,
  readFile: () => serviceAccountText(),
});
const client = createGoogleClient({ auth, fetchImpl, now: () => now().getTime() });
const ctx = { config: scenarioConfig(), auth, client, now };

const snapshot = await collectSourceSnapshot(ctx, SCENARIO_RANGE, { budgetMs: 200 });
const health = await collectSourceHealth(ctx, { budgetMs: 200 });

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
