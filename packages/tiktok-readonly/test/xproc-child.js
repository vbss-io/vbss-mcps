import { createClient } from "../src/client.js";
import { createStore } from "../src/store.js";
import { createTokenManager } from "../src/token.js";

const { STATE_DIR, ROLE, CHILD_INDEX, ITERATIONS, SEED } = process.env;
const index = Number(CHILD_INDEX);
const iterations = Number(ITERATIONS);
const pending = new Map();
let counter = 0;

process.on("message", (reply) => {
  const resolve = pending.get(reply.id);
  if (!resolve) return;
  pending.delete(reply.id);
  resolve(new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } }));
});

const fetchImpl = (url, init) =>
  new Promise((resolve) => {
    counter += 1;
    const id = `${process.pid}-${counter}`;
    pending.set(id, resolve);
    process.send({ type: "fetch", id, url: String(url), body: init.body ?? null });
  });

const config = { clientKey: "client-key", clientSecret: "client-secret-value", redirectUri: "https://example.test/", accounts: [], secrets: ["client-secret-value"] };
const account = { key: "acc", project: "proj", seedRefreshToken: SEED === "" ? null : SEED };
const client = createClient({ secrets: config.secrets, fetchImpl });
const store = createStore({ dir: STATE_DIR });
const tokens = createTokenManager({ store, client, config });

function day(offset) {
  return new Date(Date.UTC(2026, 0, 1 + offset)).toISOString().slice(0, 10);
}

try {
  const seen = [];
  const errors = [];
  let authSeq = null;
  for (let step = 0; step < iterations; step++) {
    if (ROLE === "auth" && step === 1) {
      await new Promise((resolve) => setTimeout(resolve, 5 + index * 3));
      authSeq = await tokens.saveAuthorization(account, {
        access_token: `act.auth-${process.pid}-aaaaaaaaaaaa`,
        refresh_token: `rft.auth-${process.pid}-bbbbbbbbbbbb`,
        expires_in: 86400,
        refresh_expires_in: 31536000,
        scope: "user.info.basic,user.info.stats,video.list",
      });
    }
    try {
      const session = await tokens.ensureAccess(account);
      seen.push({ seq: session.seq, state: session.credential.state, accessToken: session.accessToken, pending: session.pending });
    } catch (error) {
      errors.push(error?.code ?? String(error?.message ?? error));
    }
    await store.recordTotals("acc", day(index * iterations + step), { followers: index, likes: step, videos: 1 });
  }
  process.send({ type: "done", index, seen, errors, authSeq });
} catch (error) {
  process.send({ type: "done", index, fatal: String(error?.message ?? error) });
}
process.exit(0);
