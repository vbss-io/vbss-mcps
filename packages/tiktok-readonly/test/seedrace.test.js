import { test } from "node:test";
import assert from "node:assert/strict";
import { ACCOUNTS, makeContext, sha, tokenOk, viewOf } from "./helpers.js";

const ROUNDS = 200;
const SEEDS = ["rft.seed-aaaa-aaaa-aaaa-0001", "rft.seed-bbbb-bbbb-bbbb-0002", "rft.seed-cccc-cccc-cccc-0003"];
const HELPER = { access_token: "act.helper-access-aaaa", expires_in: 86400, refresh_token: "rft.helper-refresh-aaaa", refresh_expires_in: 31536000, scope: "video.list" };
const METHODS = ["open", "readdir", "readFile", "stat", "writeFile", "rename", "mkdir", "rm"];

function lcg(seed) {
  let state = seed * 2654435761 + 12345;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

function jitter(fs, rand) {
  for (const name of METHODS) {
    const original = fs[name].bind(fs);
    fs[name] = async (...args) => {
      const ticks = Math.floor(rand() * 4);
      for (let index = 0; index < ticks; index++) await new Promise((resolve) => setImmediate(resolve));
      return original(...args);
    };
  }
}

test("in-process race: three seed managers and the auth helper on an empty chain always end on the auth token", async () => {
  let seedFirst = 0;
  let authFirst = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const shared = { files: new Map(), dirs: new Set() };
    const rand = lcg(round + 1);
    const make = (seedRefreshToken) => {
      const accounts = [{ ...ACCOUNTS[0], seedRefreshToken }];
      const ctx = makeContext(() => tokenOk(), { files: {}, accounts, sharedFiles: shared.files, sharedDirs: shared.dirs });
      jitter(ctx.fs, rand);
      return { ctx, account: accounts[0] };
    };
    const managers = SEEDS.map(make);
    const helper = make(null);
    const outcomes = await Promise.all([
      ...managers.map(({ ctx, account }) => ctx.tokens.ensureAccess(account).then(() => null, (error) => error)),
      helper.ctx.tokens.saveAuthorization(helper.account, HELPER),
    ]);
    assert.deepEqual(outcomes.slice(0, 3).filter((error) => error !== null), [], `round ${round}`);
    const view = viewOf(helper.ctx);
    view.tokens.forEach((token, index) => assert.equal(token.seq, index + 1, `round ${round}: contiguous seqs`));
    assert.equal(view.current.source, "auth", `round ${round}: the auth token is current`);
    assert.equal(view.current.refreshHash, sha(HELPER.refresh_token));
    const seedRows = view.tokens.filter((token) => token.source === "seed");
    assert.ok(seedRows.length <= 1, `round ${round}: at most one seed adopted`);
    assert.ok(seedRows.every((token) => token.seq < view.current.seq), `round ${round}: no seed above the auth token`);
    assert.deepEqual(view.invalid, []);
    assert.deepEqual(view.leftovers, []);
    if (seedRows.length === 1) seedFirst += 1;
    else authFirst += 1;
  }
  assert.ok(seedFirst > 0 && authFirst > 0, `both orderings were exercised (seed first ${seedFirst}, auth first ${authFirst})`);
});
