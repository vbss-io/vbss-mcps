import { isExpiredCredential } from "./client.js";
import { refreshToken } from "./instagram.js";
import { ADOPTED_SEEDS_CAP, entryOf } from "./state.js";
import { messageOf, sha256 } from "./util.js";

const HOUR_MS = 3600000;
const DAY_MS = 86400000;
export const REFRESH_MIN_AGE_MS = DAY_MS;
export const REFRESH_WINDOW_MS = 20 * DAY_MS;
export const REFRESH_RETRY_MS = HOUR_MS;
export const EXPIRING_MS = 14 * DAY_MS;

export class TokenExpiredError extends Error {
  constructor(account) {
    super(
      `Instagram token of account "${account.key}" is expired or invalid: generate a new token in the Meta app dashboard (Instagram > API setup with Instagram login > Generate token) and set ${account.envName}`
    );
    this.name = "TokenExpiredError";
    this.account = account.key;
  }
}

export function credentialFor(expiresAt, nowMs) {
  if (expiresAt === null) return { state: "unknown", expiresAt: null };
  const expiresMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresMs) || expiresMs <= nowMs) return { state: "expired", expiresAt };
  if (expiresMs - nowMs <= EXPIRING_MS) return { state: "expiring", expiresAt };
  return { state: "valid", expiresAt };
}

function isExpiredAt(entry, nowMs) {
  return entry.expiresAt !== null && !(Date.parse(entry.expiresAt) > nowMs);
}

function shouldAdoptSeed(entry, account, seedHash, nowMs) {
  if (entry.token === null) return true;
  if (seedHash === entry.seedHash || entry.adoptedSeeds.includes(seedHash)) return false;
  return account.forceSeed === true || isExpiredAt(entry, nowMs);
}

function adoptSeed(entry, account, seedHash, nowMs) {
  entry.token = account.seedToken;
  entry.seedHash = seedHash;
  entry.adoptedSeeds = [...entry.adoptedSeeds.filter((item) => item !== seedHash), seedHash].slice(-ADOPTED_SEEDS_CAP);
  entry.obtainedAt = new Date(nowMs).toISOString();
  entry.expiresAt = null;
  entry.expiryKnown = false;
  entry.refreshFailedAt = null;
  entry.refreshError = null;
}

function refreshDue(entry, nowMs) {
  const ageMs = nowMs - Date.parse(entry.obtainedAt);
  if (!(ageMs > REFRESH_MIN_AGE_MS)) return false;
  if (entry.refreshFailedAt !== null && nowMs - Date.parse(entry.refreshFailedAt) < REFRESH_RETRY_MS) return false;
  if (entry.expiresAt === null) return true;
  return Date.parse(entry.expiresAt) - nowMs <= REFRESH_WINDOW_MS;
}

export function createTokenManager({ store, client, now = () => new Date() }) {
  function ensureFresh(account) {
    return store.transaction(async (state, markDirty) => {
      const nowMs = now().getTime();
      const entry = entryOf(state, account.key);
      const seedHash = sha256(account.seedToken);
      if (shouldAdoptSeed(entry, account, seedHash, nowMs)) {
        adoptSeed(entry, account, seedHash, nowMs);
        markDirty();
      } else if (entry.obtainedAt === null || Number.isNaN(Date.parse(entry.obtainedAt))) {
        entry.obtainedAt = new Date(nowMs).toISOString();
        markDirty();
      }
      client.register(entry.token);
      client.register(account.seedToken);
      let refreshed = false;
      if (!isExpiredAt(entry, nowMs) && refreshDue(entry, nowMs)) {
        try {
          const next = await refreshToken(client, entry.token);
          client.register(next.token);
          entry.token = next.token;
          entry.obtainedAt = new Date(nowMs).toISOString();
          entry.expiresAt = new Date(nowMs + next.expiresInMs).toISOString();
          entry.expiryKnown = true;
          entry.refreshFailedAt = null;
          entry.refreshError = null;
          refreshed = true;
        } catch (error) {
          if (isExpiredCredential(error)) {
            entry.expiresAt = new Date(nowMs).toISOString();
            entry.refreshFailedAt = null;
            entry.refreshError = null;
          } else {
            entry.refreshFailedAt = new Date(nowMs).toISOString();
            entry.refreshError = messageOf(error, [entry.token, account.seedToken]);
          }
        }
        markDirty();
      }
      return {
        token: entry.token,
        credential: credentialFor(entry.expiresAt, nowMs),
        expiryKnown: entry.expiryKnown && entry.expiresAt !== null,
        refreshed,
        refreshError: entry.refreshError,
      };
    });
  }

  function invalidate(account, failedToken) {
    const nowIso = now().toISOString();
    return store.transaction(async (state, markDirty) => {
      const entry = entryOf(state, account.key);
      if (entry.token !== failedToken) return { expired: false, expiresAt: nowIso, replacement: entry.token };
      entry.expiresAt = nowIso;
      markDirty();
      return { expired: true, expiresAt: nowIso, replacement: null };
    });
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
        const result = await invalidate(account, session.token);
        if (result.expired || attempt >= 1 || result.replacement === null) {
          throw Object.assign(new TokenExpiredError(account), { expiresAt: result.expiresAt });
        }
        session = await ensureFresh(account);
      }
    }
  }

  return { ensureFresh, invalidate, withToken };
}
