import { TiktokApiError, isExpiredCredential } from "./client.js";
import { ORPHAN_MS } from "./store.js";
import { refreshAccessToken, tokenRecord } from "./tiktok.js";
import { messageOf, sha256 } from "./util.js";

const MINUTE_MS = 60000;
const DAY_MS = 86400000;
export const REFRESH_MARGIN_MS = 10 * MINUTE_MS;
export const STILL_VALID_MS = 30000;
export const EXPIRING_MS = 30 * DAY_MS;
export const CLAIM_DEAD_MS = 3 * MINUTE_MS;
export const REFRESH_RETRY_MS = 5 * MINUTE_MS;
export const REFRESH_WAIT_MS = 45000;
export const MAX_RETRIES = 5;
export const SEED_RETRIES = 5;

export class CredentialError extends TiktokApiError {
  constructor(account, state) {
    const wording = state === "unknown" ? "missing" : "expired or invalid";
    super(`TikTok credential of account "${account.key}" is ${wording}: run the auth helper (node src/auth.js ${account.key})`, {
      code: state === "unknown" ? "credential_missing" : "credential_expired",
    });
    this.name = "CredentialError";
  }
}

export class RefreshPendingError extends TiktokApiError {
  constructor(account, detail) {
    super(`token refresh of account "${account.key}" is not finished (${detail}): try again shortly, no TikTok call was made`, { code: "refresh_pending" });
    this.name = "RefreshPendingError";
  }
}

export function credentialOf(row, nowMs) {
  if (row === null) return { state: "unknown", expiresAt: null };
  const parsed = typeof row.refreshExpiresAt === "string" ? Date.parse(row.refreshExpiresAt) : Number.NaN;
  const expiresAt = Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  if (row.invalid === true) return { state: "expired", expiresAt: expiresAt ?? new Date(nowMs).toISOString() };
  if (expiresAt === null) return { state: "valid", expiresAt: null };
  if (parsed <= nowMs) return { state: "expired", expiresAt };
  if (parsed - nowMs < EXPIRING_MS) return { state: "expiring", expiresAt };
  return { state: "valid", expiresAt };
}

function accessValidFor(row, nowMs, marginMs) {
  if (typeof row.accessToken !== "string" || row.accessToken === "" || row.rejected === true) return false;
  const expires = Date.parse(row.accessExpiresAt ?? "");
  return !Number.isNaN(expires) && expires - nowMs > marginMs;
}

function attemptIndex(name, seq) {
  if (name === String(seq)) return 0;
  const numbered = /^\.retry(\d+)$/.exec(name.slice(String(seq).length));
  return numbered ? Number(numbered[1]) : null;
}

function attemptName(seq, index) {
  return index === 0 ? String(seq) : `${seq}.retry${index}`;
}

export function createTokenManager({ store, client, config, now = () => new Date() }) {
  const seedDone = new Set();
  const events = new Map();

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
    if (age === null || age < ORPHAN_MS || retries >= SEED_RETRIES) return false;
    return store.exclusive(`${marker}.retry${retries + 1}`, { at: nowIso });
  }

  async function findByHash(key, hash) {
    for (const seq of await store.listSeqs(key)) {
      const row = await store.readToken(key, seq);
      if (row && row.refreshHash === hash) return seq;
    }
    return null;
  }

  async function adoptSeed(account) {
    if (account.seedRefreshToken === null || seedDone.has(account.key)) return;
    const hash = sha256(account.seedRefreshToken);
    const marker = `seeds/${account.key}/${hash}`;
    const nowIso = now().toISOString();
    const adopt = (await store.exclusive(marker, { at: nowIso })) || (await rescueSeed(marker, nowIso));
    if (adopt) {
      const seq =
        (await findByHash(account.key, hash)) ??
        (await store.createToken(account.key, {
          accessToken: null,
          accessExpiresAt: null,
          refreshToken: account.seedRefreshToken,
          refreshExpiresAt: null,
          refreshHash: hash,
          scope: null,
          obtainedAt: nowIso,
          source: "seed",
          fromSeq: null,
        }));
      await store.writeJson(marker, { at: nowIso, seq });
    }
    seedDone.add(account.key);
  }

  async function markers(rel) {
    return new Set((await store.list(rel)).map(Number).filter(Number.isFinite));
  }

  async function readCurrent(key) {
    const seqs = await store.listSeqs(key);
    if (seqs.length === 0) return null;
    const invalid = await markers(`invalid/${key}`);
    const rejected = await markers(`rejected/${key}`);
    for (const seq of seqs) {
      const row = await store.readToken(key, seq);
      if (row) return { ...row, seq, invalid: invalid.has(seq), rejected: rejected.has(seq) };
    }
    return null;
  }

  async function currentOrWait(account) {
    return (await readCurrent(account.key)) ?? (await store.waitFor(() => readCurrent(account.key)));
  }

  async function waitForSuccessor(key, seq) {
    return store.waitFor(async () => {
      const current = await readCurrent(key);
      return current && (current.seq > seq || current.invalid) ? current : null;
    }, REFRESH_WAIT_MS);
  }

  async function nextAttempt(key, seq) {
    const names = (await store.list(`refresh/${key}`)).map((name) => [name, attemptIndex(name, seq)]).filter(([, index]) => index !== null);
    if (names.length === 0) return { allowed: true, index: 0, name: String(seq), inFlight: false, error: null };
    const latest = names.reduce((best, item) => (item[1] > best[1] ? item : best));
    const next = latest[1] + 1;
    const failed = await store.readJson(`refresh/${key}/${seq}.failed`);
    let allowed;
    let inFlight = false;
    let error = null;
    if (failed && failed.attempt === latest[1]) {
      allowed = ((await store.ageMs(`refresh/${key}/${seq}.failed`)) ?? 0) >= REFRESH_RETRY_MS;
      error = allowed ? null : (failed.error ?? null);
    } else {
      allowed = ((await store.ageMs(`refresh/${key}/${latest[0]}`)) ?? 0) >= CLAIM_DEAD_MS;
      inFlight = !allowed;
    }
    if (allowed && next > MAX_RETRIES) {
      return { allowed: false, index: next, name: attemptName(seq, next), inFlight: false, error: "refresh attempts are exhausted" };
    }
    return { allowed, index: next, name: attemptName(seq, next), inFlight, error };
  }

  async function markInvalid(key, seq) {
    await store.exclusive(`invalid/${key}/${seq}`, { at: now().toISOString() });
  }

  async function runRefresh(account, current, attempt) {
    const nowIso = now().toISOString();
    try {
      const response = await refreshAccessToken(client, config, current.refreshToken);
      const record = tokenRecord(response, now().getTime(), current);
      const created = await store.createTokenAt(account.key, current.seq + 1, {
        ...record,
        refreshHash: sha256(record.refreshToken ?? current.refreshToken),
        obtainedAt: nowIso,
        source: "refresh",
        fromSeq: current.seq,
      });
      return { refreshed: created, discarded: !created, error: null };
    } catch (error) {
      if (isExpiredCredential(error)) {
        await markInvalid(account.key, current.seq);
        return { refreshed: false, discarded: false, error: null };
      }
      const message = messageOf(error, [current.refreshToken, current.accessToken, ...config.secrets]);
      await store.writeJson(`refresh/${account.key}/${current.seq}.failed`, { attempt: attempt.index, at: nowIso, error: message }).catch(() => {});
      return { refreshed: false, discarded: false, error: message };
    }
  }

  async function refreshIfDue(account, current, canUseCurrent) {
    const attempt = await nextAttempt(account.key, current.seq);
    if (!attempt.allowed) {
      if (attempt.inFlight && !canUseCurrent) await waitForSuccessor(account.key, current.seq);
      return { refreshed: false, discarded: false, error: attempt.error, inFlight: attempt.inFlight };
    }
    if (!(await store.exclusive(`refresh/${account.key}/${attempt.name}`, { at: now().toISOString() }))) {
      if (!canUseCurrent) await waitForSuccessor(account.key, current.seq);
      return { refreshed: false, discarded: false, error: null, inFlight: true };
    }
    const latest = await readCurrent(account.key);
    if (latest && latest.seq > current.seq) return { refreshed: false, discarded: false, error: null, inFlight: false };
    return { ...(await runRefresh(account, current, attempt)), inFlight: false };
  }

  async function inspect(account) {
    await adoptSeed(account);
    const current = account.seedRefreshToken === null ? await readCurrent(account.key) : await currentOrWait(account);
    return { current, credential: credentialOf(current, now().getTime()) };
  }

  async function ensureAccess(account) {
    const { current: first } = await inspect(account);
    let current = first;
    const event = { refreshed: false, discarded: false, error: null };
    events.set(account.key, event);
    if (current === null) return { accessToken: null, seq: null, credential: credentialOf(null, 0), pending: null };
    let credential = credentialOf(current, now().getTime());
    if (credential.state !== "expired" && !accessValidFor(current, now().getTime(), REFRESH_MARGIN_MS)) {
      const canUseCurrent = accessValidFor(current, now().getTime(), STILL_VALID_MS);
      const result = await refreshIfDue(account, current, canUseCurrent);
      Object.assign(event, { refreshed: result.refreshed, discarded: result.discarded, error: result.error });
      current = (await readCurrent(account.key)) ?? current;
      credential = credentialOf(current, now().getTime());
      const usable = credential.state !== "expired" && accessValidFor(current, now().getTime(), STILL_VALID_MS);
      if (credential.state !== "expired" && !usable) {
        const detail = result.error ?? (result.inFlight ? "another process is refreshing" : "waiting for the next attempt");
        return { accessToken: null, seq: current.seq, credential, pending: detail };
      }
    }
    if (credential.state === "expired") return { accessToken: null, seq: current.seq, credential, pending: null };
    return { accessToken: current.accessToken, seq: current.seq, credential, pending: null };
  }

  async function withToken(account, call) {
    let session = await ensureAccess(account);
    for (let attempt = 0; ; attempt++) {
      if (session.credential.state === "unknown" || session.credential.state === "expired") {
        throw new CredentialError(account, session.credential.state);
      }
      if (session.accessToken === null) throw new RefreshPendingError(account, session.pending);
      try {
        return await call(session.accessToken, session);
      } catch (error) {
        const rejected = error?.code === "access_token_invalid" || error?.status === 401;
        if (!rejected || attempt >= 1) throw error;
        await store.exclusive(`rejected/${account.key}/${session.seq}`, { at: now().toISOString() });
        session = await ensureAccess(account);
      }
    }
  }

  return {
    inspect: async (account) => (await inspect(account)).credential,
    ensureAccess,
    withToken,
    readCurrent,
    lastEvent: (key) => events.get(key) ?? { refreshed: false, discarded: false, error: null },
    saveAuthorization: async (account, response) => {
      const record = tokenRecord(response, now().getTime());
      if (record.refreshToken === null) throw new Error("TikTok did not return a refresh token");
      return store.createToken(account.key, {
        ...record,
        refreshHash: sha256(record.refreshToken),
        obtainedAt: now().toISOString(),
        source: "auth",
        fromSeq: null,
      });
    },
  };
}
