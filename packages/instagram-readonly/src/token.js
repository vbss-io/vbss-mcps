import { isExpiredCredential } from "./client.js";
import { refreshToken } from "./instagram.js";
import { ORPHAN_MS } from "./store.js";
import { knownErrorClass } from "./schemas.js";
import { messageOf, OwnError, parseGraphTime, sha256 } from "./util.js";

const HOUR_MS = 3600000;
const DAY_MS = 86400000;
export const REFRESH_MIN_AGE_MS = DAY_MS;
export const REFRESH_WINDOW_MS = 20 * DAY_MS;
export const REFRESH_RETRY_MS = HOUR_MS;
export const CLAIM_DEAD_MS = ORPHAN_MS;
export const SEED_RETRIES = 5;
export const EXPIRING_MS = 14 * DAY_MS;

export class TokenExpiredError extends OwnError {
  constructor(account) {
    super(
      `Instagram token of account "${account.key}" is expired or invalid: generate a new token in the Meta app dashboard (Instagram > API setup with Instagram login > Generate token), set ${account.envName} and restart the MCP server`
    );
    this.name = "TokenExpiredError";
    this.account = account.key;
  }
}

export function credentialFor(expiresAt, nowMs) {
  const expiresMs = parseGraphTime(expiresAt);
  if (Number.isNaN(expiresMs)) return { state: "unknown", expiresAt: null };
  const canonical = new Date(expiresMs).toISOString();
  if (expiresMs <= nowMs) return { state: "expired", expiresAt: canonical };
  if (expiresMs - nowMs <= EXPIRING_MS) return { state: "expiring", expiresAt: canonical };
  return { state: "valid", expiresAt: canonical };
}

export function datesReadable(token, nowMs) {
  const obtained = parseGraphTime(token.obtainedAt);
  if (Number.isNaN(obtained) || obtained > nowMs + DAY_MS) return false;
  return token.expiresAt === undefined || token.expiresAt === null || !Number.isNaN(parseGraphTime(token.expiresAt));
}

function isDue(token, nowMs) {
  if (!datesReadable(token, nowMs)) return true;
  const ageMs = nowMs - parseGraphTime(token.obtainedAt);
  if (!(ageMs > REFRESH_MIN_AGE_MS)) return false;
  const expires = parseGraphTime(token.expiresAt);
  if (Number.isNaN(expires)) return true;
  return expires - nowMs <= REFRESH_WINDOW_MS;
}

function attemptIndex(name, seq) {
  if (name === String(seq)) return 0;
  const suffix = name.slice(String(seq).length);
  const numbered = /^\.retry(\d+)$/.exec(suffix);
  return numbered ? Number(numbered[1]) : null;
}

function attemptName(seq, index) {
  if (index === 0) return String(seq);
  return `${seq}.retry${index}`;
}

export function createTokenManager({ store, client, now = () => new Date() }) {
  const seedDone = new Set();

  async function rescueSeed(marker, nowIso) {
    const info = await store.readJson(marker);
    if (info !== null && info.seq !== undefined) return false;
    let latest = marker;
    let retries = 0;
    for (let attempt = 1; attempt <= SEED_RETRIES; attempt++) {
      if ((await store.ageMs(`${marker}.retry${attempt}`)) !== null) {
        latest = `${marker}.retry${attempt}`;
        retries = attempt;
      }
    }
    const age = await store.ageMs(latest);
    if (age === null || age < CLAIM_DEAD_MS || retries >= SEED_RETRIES) return false;
    return store.exclusive(`${marker}.retry${retries + 1}`, { at: nowIso });
  }

  async function findByHash(key, hash) {
    for (const seq of await store.listSeqs(key)) {
      const row = await store.readToken(key, seq);
      if (row && row.tokenHash === hash) return seq;
    }
    return null;
  }

  async function adoptSeed(account) {
    if (seedDone.has(account.key)) return;
    const hash = sha256(account.seedToken);
    const marker = `seeds/${account.key}/${hash}`;
    const nowIso = now().toISOString();
    const adopt = (await store.exclusive(marker, { at: nowIso })) || (await rescueSeed(marker, nowIso));
    if (adopt) {
      const seq =
        (await findByHash(account.key, hash)) ??
        (await store.createToken(account.key, {
          tokenHash: hash,
          token: account.seedToken,
          obtainedAt: nowIso,
          expiresAt: null,
          source: "seed",
          fromSeq: null,
        }));
      await store.writeJson(marker, { at: nowIso, seq });
    }
    seedDone.add(account.key);
  }

  async function readCurrent(key) {
    const seqs = await store.listSeqs(key);
    if (seqs.length === 0) return null;
    const invalid = new Set((await store.list(`invalid/${key}`)).map(Number));
    for (const seq of seqs) {
      const row = await store.readToken(key, seq);
      if (row) return { ...row, seq, invalid: invalid.has(seq) };
    }
    return null;
  }

  async function currentOrWait(key) {
    const current = (await readCurrent(key)) ?? (await store.waitFor(() => readCurrent(key)));
    if (!current) throw new OwnError("no Instagram token is available in the state directory");
    return current;
  }

  async function waitForSuccessor(key, seq) {
    return store.waitFor(async () => {
      const current = await readCurrent(key);
      return current && current.seq > seq ? current : null;
    });
  }

  async function nextAttempt(key, seq) {
    const names = (await store.list(`refresh/${key}`)).map((name) => [name, attemptIndex(name, seq)]).filter(([, index]) => index !== null);
    if (names.length === 0) return { allowed: true, index: 0, name: String(seq), inFlight: false, error: null };
    const latest = names.reduce((best, item) => (item[1] > best[1] ? item : best));
    const failed = await store.readJson(`refresh/${key}/${seq}.failed`);
    if (failed && failed.attempt === latest[1]) {
      const age = (await store.ageMs(`refresh/${key}/${seq}.failed`)) ?? 0;
      const allowed = age >= REFRESH_RETRY_MS;
      return { allowed, index: latest[1] + 1, name: attemptName(seq, latest[1] + 1), inFlight: false, error: allowed || failed.error === undefined || failed.error === null ? null : knownErrorClass(failed.error) };
    }
    const age = (await store.ageMs(`refresh/${key}/${latest[0]}`)) ?? 0;
    const allowed = age >= CLAIM_DEAD_MS;
    return { allowed, index: latest[1] + 1, name: attemptName(seq, latest[1] + 1), inFlight: !allowed, error: null };
  }

  async function invalidate(account, seq) {
    await store.exclusive(`invalid/${account.key}/${seq}`, { at: now().toISOString() });
  }

  async function runRefresh(account, current, attempt) {
    const unreadable = !datesReadable(current, now().getTime());
    const nowIso = now().toISOString();
    try {
      const next = await refreshToken(client, current.token);
      client.register(next.token);
      const created = await store.createTokenAt(account.key, current.seq + 1, {
        tokenHash: sha256(next.token),
        token: next.token,
        obtainedAt: nowIso,
        expiresAt: new Date(now().getTime() + next.expiresInMs).toISOString(),
        source: "refresh",
        fromSeq: current.seq,
      });
      return { refreshed: created, discarded: !created, error: null };
    } catch (error) {
      if (isExpiredCredential(error) && !unreadable) {
        await invalidate(account, current.seq);
        return { refreshed: false, discarded: false, error: null };
      }
      const message = messageOf(error, [current.token, account.seedToken]);
      await store.writeJson(`refresh/${account.key}/${current.seq}.failed`, { attempt: attempt.index, at: nowIso, error: message });
      return { refreshed: false, discarded: false, error: message };
    }
  }

  async function refreshIfDue(account, current) {
    const attempt = await nextAttempt(account.key, current.seq);
    if (!attempt.allowed) {
      if (!attempt.inFlight) return { refreshed: false, discarded: false, error: attempt.error };
      await waitForSuccessor(account.key, current.seq);
      return { refreshed: false, discarded: false, error: null };
    }
    if (!(await store.exclusive(`refresh/${account.key}/${attempt.name}`, { at: now().toISOString() }))) {
      await waitForSuccessor(account.key, current.seq);
      return { refreshed: false, discarded: false, error: null };
    }
    const latest = await readCurrent(account.key);
    if (latest && latest.seq > current.seq) return { refreshed: false, discarded: false, error: null };
    return runRefresh(account, current, attempt);
  }

  async function ensureFresh(account) {
    await adoptSeed(account);
    let current = await currentOrWait(account.key);
    client.register(current.token);
    client.register(account.seedToken);
    const nowMs = now().getTime();
    let refreshed = false;
    let refreshDiscarded = false;
    let refreshError = null;
    if (!current.invalid && credentialFor(current.expiresAt ?? null, nowMs).state !== "expired" && isDue(current, nowMs)) {
      const result = await refreshIfDue(account, current);
      refreshed = result.refreshed;
      refreshDiscarded = result.discarded;
      refreshError = result.error;
      current = await currentOrWait(account.key);
      client.register(current.token);
    }
    const credential = current.invalid
      ? { state: "expired", expiresAt: new Date(nowMs).toISOString() }
      : credentialFor(current.expiresAt ?? null, nowMs);
    return {
      token: current.token,
      seq: current.seq,
      credential,
      expiryKnown: credential.expiresAt !== null && current.invalid !== true,
      refreshed,
      refreshDiscarded,
      refreshError,
      datesUnreadable: !datesReadable(current, now().getTime()),
    };
  }

  async function withToken(account, fn) {
    let session = await ensureFresh(account);
    for (let attempt = 0; ; attempt++) {
      if (session.credential.state === "expired") {
        throw Object.assign(new TokenExpiredError(account), { expiresAt: session.credential.expiresAt });
      }
      try {
        return await fn(session.token, session);
      } catch (error) {
        if (!isExpiredCredential(error)) throw error;
        await invalidate(account, session.seq);
        const latest = await readCurrent(account.key);
        if (!latest || latest.seq <= session.seq || latest.invalid || attempt >= 1) {
          throw Object.assign(new TokenExpiredError(account), { expiresAt: now().toISOString() });
        }
        session = await ensureFresh(account);
      }
    }
  }

  return { ensureFresh, invalidate, withToken, readCurrent };
}
