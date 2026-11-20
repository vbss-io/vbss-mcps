import { createClient } from "../src/client.js";
import { createStateStore } from "../src/state.js";
import { createTokenManager } from "../src/token.js";
import { addDays } from "../src/util.js";

const { STATE_FILE, SEED, CHILD_INDEX, ITERATIONS, FIXED_NOW, DAY_BASE } = process.env;
const index = Number(CHILD_INDEX);
const iterations = Number(ITERATIONS);
const fixedNow = new Date(FIXED_NOW);
let refreshCount = 0;

const fetchImpl = async (url) => {
  const parsed = new URL(url);
  if (parsed.pathname !== "/refresh_access_token") {
    return new Response(JSON.stringify({ error: { message: "unexpected", code: 100 } }), { status: 400 });
  }
  refreshCount += 1;
  const token = `IGAArotated-${process.pid}-${refreshCount}-1234567890abcdef`;
  process.send({ type: "refresh", token, usedToken: parsed.searchParams.get("access_token") });
  await new Promise((resolve) => setTimeout(resolve, 40));
  return new Response(JSON.stringify({ access_token: token, token_type: "bearer", expires_in: 5184000 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

const account = { key: "acc", project: "proj", envName: "INSTAGRAM_ACC_TOKEN", seedToken: SEED };
const client = createClient({ fetchImpl, version: "v27.0" });
const store = createStateStore({ file: STATE_FILE });
const tokens = createTokenManager({ store, client, now: () => fixedNow });

try {
  const seen = [];
  for (let step = 0; step < iterations; step++) {
    const session = await tokens.ensureFresh(account);
    seen.push(session.token);
    const day = addDays(DAY_BASE, index * iterations + step);
    await store.transaction(async (state, markDirty) => {
      state.accounts.acc.history[day] = { followers: index, follows: step, mediaCount: 1 };
      markDirty();
    });
  }
  process.send({ type: "done", index, seen });
} catch (error) {
  process.send({ type: "done", index, error: String(error?.message ?? error) });
}
process.exit(0);
