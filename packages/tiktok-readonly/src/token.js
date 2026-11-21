import { TiktokApiError, isExpiredCredential } from "./client.js";
import { ORPHAN_MS, seqName } from "./store.js";
import { refreshAccessToken, refreshRecord, tokenRecord } from "./tiktok.js";
import { INVALID_MARKER, SafeError, errorClassOf, messageOf, parseInstant, sha256 } from "./util.js";

const MINUTE_MS = 60000;
const DAY_MS = 86400000;
export const REFRESH_MARGIN_MS = 10 * MINUTE_MS;
export const STILL_VALID_MS = 30000;
export const EXPIRING_MS = 30 * DAY_MS;
export const CLAIM_DEAD_MS = 10 * MINUTE_MS;
export const CLAIM_OWN_MS = 2 * MINUTE_MS;
export const BACKOFF_MS = [5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS];
export const REFRESH_WAIT_MS = 10000;
export const SEED_RETRIES = 5;
const DEGRADED_ERROR = "unrecognized response shape (oauth token)";

export function backoffFor(attempt) {
  return BACKOFF_MS[Math.min(Math.max(0, Number(attempt) || 0), BACKOFF_MS.length - 1)];
}

export class CredentialError extends TiktokApiError {
  constructor(account, state, damagedSeq = null) {
    const hint = `run the auth helper (node src/auth.js ${account.key})`;
    const message =
      damagedSeq !== null
        ? `TikTok credential of account "${account.key}": token chain damaged at seq ${damagedSeq}: ${hint}`
        : `TikTok credential of account "${account.key}" is ${state === "unknown" ? "missing" : "expired or invalid"}: ${hint}`;
    super(message, { code: state === "unknown" ? "credential_missing" : "credential_expired" });
    this.name = "CredentialError";
  }
}

export class RefreshPendingError extends TiktokApiError {
  constructor(account, detail, { called = false } = {}) {
    const message = called
      ? `token refresh of account "${account.key}" failed (${detail}): try again later`
      : `token refresh of account "${account.key}" is pending (${detail}): no TikTok call was made, try again later`;
    super(message, { code: "refresh_pending" });
    this.name = "RefreshPendingError";
  }
}

export function credentialOf(row, nowMs) {
  if (row === null) return { state: "unknown", expiresAt: null };
  if (row.pending === true) return { state: "unknown", expiresAt: null, pendingSeq: row.seq };
  if (row.damaged === true) return { state: "expired", expiresAt: new Date(nowMs).toISOString(), damagedSeq: row.seq };
  const expiresAt = parseInstant(row.refreshExpiresAt);
  const parsed = expiresAt === null ? Number.NaN : Date.parse(expiresAt);
  if (row.invalid === true) return { state: "expired", expiresAt: expiresAt ?? new Date(nowMs).toISOString() };
  if (expiresAt === null) return { state: "valid", expiresAt: null };
  if (parsed <= nowMs) return { state: "expired", expiresAt };
  if (parsed - nowMs < EXPIRING_MS) return { state: "expiring", expiresAt };
  return { state: "valid", expiresAt };
}

function accessValidFor(row, nowMs, marginMs) {
  if (typeof row.accessToken !== "string" || row.accessToken === "" || row.rejected === true) return false;
  const expiresAt = parseInstant(row.accessExpiresAt);
  return expiresAt !== null && Date.parse(expiresAt) - nowMs > marginMs;
}

function failedRecord(value) {
  if (value === null || typeof value !== "object" || !Number.isInteger(value.attempt) || value.attempt < 0) return null;
  return { attempt: value.attempt, error: value.error === undefined || value.error === null ? null : errorClassOf(value.error) };
}

function attemptIndex(name, seq) {
  const prefix = String(seq);
  if (name === prefix) return 0;
  if (!name.startsWith(`${prefix}.retry`)) return null;
  const numbered = /^\.retry(\d+)$/.exec(name.slice(prefix.length));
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
    const top = await readCurrent(account.key);
    if (top !== null && (top.pending === true || top.damaged === true)) return;
    const hash = sha256(account.seedRefreshToken);
    const marker = `seeds/${account.key}/${hash}`;
    const nowIso = now().toISOString();
    const adopt = (await store.exclusive(marker, { at: nowIso })) || (await rescueSeed(marker, nowIso));
    if (adopt) {
      const seqs = await store.listSeqs(account.key);
      const observed = seqs[0] ?? 0;
      const current = await readCurrent(account.key, seqs);
      if (current !== null && (current.pending === true || current.damaged === true)) {
        await store.remove(marker);
        return;
      }
      const beaten = current !== null && credentialOf(current, now().getTime()).state !== "expired";
      let seq = await findByHash(account.key, hash);
      if (seq === null && !beaten) {
        const created = await store.createTokenAt(account.key, observed + 1, {
          accessToken: null,
          accessExpiresAt: null,
          refreshToken: account.seedRefreshToken,
          refreshExpiresAt: null,
          refreshHash: hash,
          scope: null,
          obtainedAt: nowIso,
          source: "seed",
          fromSeq: null,
        });
        if (!created) {
          await store.remove(marker);
          return;
        }
        seq = observed + 1;
      }
      await store.writeJson(marker, { at: nowIso, seq });
    }
    seedDone.add(account.key);
  }

  async function markers(rel) {
    return new Set((await store.list(rel)).map(Number).filter(Number.isFinite));
  }

  async function readCurrent(key, observed = null) {
    let seqs = observed ?? (await store.listSeqs(key));
    for (let round = 0; seqs.length > 0; round++) {
      const seq = seqs[0];
      const state = await store.inspectToken(key, seq);
      if (state.status === "ok") {
        const invalid = await markers(`invalid/${key}`);
        const rejected = await markers(`rejected/${key}`);
        return { ...state.row, seq, invalid: invalid.has(seq), rejected: rejected.has(seq) };
      }
      if (state.status === "pending") return { pending: true, seq, refreshToken: null, accessToken: null, invalid: false, rejected: false };
      if (state.status === "damaged" || round >= 3) return { damaged: true, seq, refreshToken: null, accessToken: null, invalid: true, rejected: false };
      seqs = await store.listSeqs(key);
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
    if (names.length === 0) return { allowed: true, index: 0, name: String(seq), inFlight: false, error: null, nextAttemptAt: null };
    const latest = names.reduce((best, item) => (item[1] > best[1] ? item : best));
    const next = latest[1] + 1;
    const failed = failedRecord(await store.readJson(`refresh/${key}/${seq}.failed`));
    let waitMs;
    let age;
    let inFlight = false;
    let error = null;
    if (failed && failed.attempt === latest[1]) {
      waitMs = backoffFor(failed.attempt);
      age = (await store.ageMs(`refresh/${key}/${seq}.failed`)) ?? 0;
      error = failed.error;
    } else {
      waitMs = CLAIM_DEAD_MS;
      age = (await store.ageMs(`refresh/${key}/${latest[0]}`)) ?? 0;
      inFlight = true;
    }
    const allowed = age >= waitMs;
    return {
      allowed,
      index: next,
      name: attemptName(seq, next),
      inFlight: !allowed && inFlight,
      error: allowed ? null : error,
      nextAttemptAt: allowed ? null : new Date(now().getTime() + waitMs - age).toISOString(),
    };
  }

  async function markInvalid(key, seq) {
    await store.exclusive(`invalid/${key}/${seq}`, { at: now().toISOString() });
  }

  async function claimStillMine(key, seq, claim, index) {
    if (now().getTime() - claim.startMs >= CLAIM_OWN_MS) return false;
    const age = await store.ageMs(claim.rel);
    if (age === null || age >= CLAIM_OWN_MS) return false;
    const names = await store.list(`refresh/${key}`);
    return !names.some((name) => (attemptIndex(name, seq) ?? -1) > index);
  }

  async function runRefresh(account, current, attempt, claim) {
    const nowIso = now().toISOString();
    if (!(await claimStillMine(account.key, current.seq, claim, attempt.index))) {
      return {
        refreshed: false,
        discarded: false,
        error: null,
        called: false,
        abandoned: true,
        nextAttemptAt: new Date(claim.startMs + CLAIM_DEAD_MS).toISOString(),
      };
    }
    try {
      const response = await refreshAccessToken(client, config, current.refreshToken);
      const { record, degraded } = refreshRecord(response, now().getTime(), current);
      const created = await store.createTokenAt(account.key, current.seq + 1, {
        ...record,
        refreshHash: sha256(record.refreshToken),
        obtainedAt: nowIso,
        source: "refresh",
        fromSeq: current.seq,
      });
      if (!created || !degraded) return { refreshed: created, discarded: !created, error: null, called: true, nextAttemptAt: null };
      const next = current.seq + 1;
      await store.exclusive(`refresh/${account.key}/${next}`, { at: nowIso }).catch(() => {});
      await store.writeJson(`refresh/${account.key}/${next}.failed`, { attempt: 0, at: nowIso, error: DEGRADED_ERROR }).catch(() => {});
      return { refreshed: true, discarded: false, error: DEGRADED_ERROR, called: true, nextAttemptAt: new Date(now().getTime() + backoffFor(0)).toISOString() };
    } catch (error) {
      const newer = await readCurrent(account.key).catch(() => null);
      if (newer && newer.seq > current.seq) {
        return { refreshed: false, discarded: true, error: null, called: true, nextAttemptAt: null };
      }
      if (isExpiredCredential(error)) {
        await markInvalid(account.key, current.seq);
        return { refreshed: false, discarded: false, error: null, called: true, nextAttemptAt: null };
      }
      const described = messageOf(error, [current.refreshToken, current.accessToken, ...config.secrets]);
      const message = errorClassOf(described) === INVALID_MARKER ? "unexpected error" : described;
      await store.writeJson(`refresh/${account.key}/${current.seq}.failed`, { attempt: attempt.index, at: nowIso, error: message }).catch(() => {});
      return {
        refreshed: false,
        discarded: false,
        error: message,
        called: true,
        nextAttemptAt: new Date(now().getTime() + backoffFor(attempt.index)).toISOString(),
      };
    }
  }

  async function refreshIfDue(account, current, canUseCurrent) {
    const attempt = await nextAttempt(account.key, current.seq);
    const idle = { refreshed: false, discarded: false, called: false };
    if (!attempt.allowed) {
      if (attempt.inFlight && !canUseCurrent) await waitForSuccessor(account.key, current.seq);
      return { ...idle, error: attempt.error, inFlight: attempt.inFlight, nextAttemptAt: attempt.nextAttemptAt };
    }
    const claim = { rel: `refresh/${account.key}/${attempt.name}`, startMs: now().getTime() };
    if (!(await store.exclusive(claim.rel, { at: new Date(claim.startMs).toISOString() }))) {
      if (!canUseCurrent) await waitForSuccessor(account.key, current.seq);
      return { ...idle, error: null, inFlight: true, nextAttemptAt: null };
    }
    const latest = await readCurrent(account.key);
    if (latest && latest.seq > current.seq) return { ...idle, error: null, inFlight: false, nextAttemptAt: null };
    return { inFlight: false, ...(await runRefresh(account, current, attempt, claim)) };
  }

  async function inspect(account) {
    await adoptSeed(account);
    const current = account.seedRefreshToken === null ? await readCurrent(account.key) : await currentOrWait(account);
    return { current, credential: credentialOf(current, now().getTime()) };
  }

  function pendingDetail(result) {
    let detail = result.error;
    if (detail === null) {
      if (result.inFlight) detail = "another process is refreshing";
      else if (result.abandoned) detail = "the refresh claim went stale before the request was sent";
      else detail = "waiting for the next attempt";
    }
    return { detail: result.nextAttemptAt ? `${detail}, next attempt at ${result.nextAttemptAt}` : detail, called: result.called === true };
  }

  async function ensureAccess(account) {
    const { current: first } = await inspect(account);
    let current = first;
    const event = { refreshed: false, discarded: false, error: null };
    events.set(account.key, event);
    if (current === null) return { accessToken: null, seq: null, credential: credentialOf(null, 0), pending: null };
    let credential = credentialOf(current, now().getTime());
    if (current.pending === true) {
      return { accessToken: null, seq: current.seq, credential, pending: { detail: `token file at seq ${current.seq} is not readable yet`, called: false } };
    }
    if (credential.state !== "expired" && !accessValidFor(current, now().getTime(), REFRESH_MARGIN_MS)) {
      const canUseCurrent = accessValidFor(current, now().getTime(), STILL_VALID_MS);
      const result = await refreshIfDue(account, current, canUseCurrent);
      Object.assign(event, { refreshed: result.refreshed, discarded: result.discarded, error: result.error });
      current = (await readCurrent(account.key)) ?? current;
      credential = credentialOf(current, now().getTime());
      const usable = credential.state !== "expired" && accessValidFor(current, now().getTime(), STILL_VALID_MS);
      if (credential.state !== "expired" && !usable) {
        return { accessToken: null, seq: current.seq, credential: { state: "unknown", expiresAt: credential.expiresAt }, pending: pendingDetail(result) };
      }
    }
    if (credential.state === "expired") return { accessToken: null, seq: current.seq, credential, pending: null };
    return { accessToken: current.accessToken, seq: current.seq, credential, pending: null };
  }

  async function runWithSession(account, call, resolve) {
    let session = await resolve(false);
    for (let attempt = 0; ; attempt++) {
      if (session.pending !== null) throw new RefreshPendingError(account, session.pending.detail, { called: session.pending.called });
      if (session.credential.state === "unknown" || session.credential.state === "expired") {
        throw new CredentialError(account, session.credential.state, session.credential.damagedSeq ?? null);
      }
      try {
        return await call(session.accessToken, session);
      } catch (error) {
        const rejected = error?.code === "access_token_invalid" || error?.status === 401;
        if (!rejected || attempt >= 1) throw error;
        await store.exclusive(`rejected/${account.key}/${session.seq}`, { at: now().toISOString() });
        session = await resolve(true);
      }
    }
  }

  function openSession(account) {
    let resolved = null;
    const resolve = (fresh) => {
      if (fresh || resolved === null) resolved = ensureAccess(account);
      return resolved;
    };
    return { run: (call) => runWithSession(account, call, resolve) };
  }

  return {
    inspect: async (account) => (await inspect(account)).credential,
    ensureAccess,
    openSession,
    withToken: (account, call) => openSession(account).run(call),
    readCurrent,
    lastEvent: (key) => events.get(key) ?? { refreshed: false, discarded: false, error: null },
    saveAuthorization: async (account, response) => {
      const record = tokenRecord(response, now().getTime());
      if (record.refreshToken === null) throw new SafeError("TikTok did not return a refresh token");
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
