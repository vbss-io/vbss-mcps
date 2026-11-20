import { isExpiredCredential } from "./client.js";
import { refreshToken } from "./instagram.js";
import { entryOf } from "./state.js";
import { messageOf, sha256 } from "./util.js";

const DAY_MS = 86400000;
export const TOKEN_LIFETIME_MS = 60 * DAY_MS;
export const REFRESH_MIN_AGE_MS = DAY_MS;
export const REFRESH_WINDOW_MS = 20 * DAY_MS;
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
  const expiresMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresMs) || expiresMs <= nowMs) return { state: "expired", expiresAt };
  if (expiresMs - nowMs <= EXPIRING_MS) return { state: "expiring", expiresAt };
  return { state: "valid", expiresAt };
}

export function createTokenManager({ store, client, now = () => new Date() }) {
  async function applyRefresh(entry, current, nowMs) {
    const refreshed = await refreshToken(client, current);
    client.register(refreshed.token);
    entry.token = refreshed.token;
    entry.obtainedAt = new Date(nowMs).toISOString();
    entry.expiresAt = new Date(nowMs + refreshed.expiresInMs).toISOString();
    entry.expiryKnown = true;
  }

  function ensureFresh(account) {
    const nowMs = now().getTime();
    return store.transaction(async (state, markDirty) => {
      const entry = entryOf(state, account.key);
      const seedHash = sha256(account.seedToken);
      const newSeed = entry.token === null || entry.seedHash !== seedHash || entry.obtainedAt === null || entry.expiresAt === null;
      if (newSeed) {
        entry.token = account.seedToken;
        entry.seedHash = seedHash;
        entry.obtainedAt = new Date(nowMs).toISOString();
        entry.expiresAt = new Date(nowMs + TOKEN_LIFETIME_MS).toISOString();
        entry.expiryKnown = false;
        markDirty();
      }
      client.register(entry.token);
      client.register(account.seedToken);
      let refreshed = false;
      let refreshError = null;
      const ageMs = nowMs - Date.parse(entry.obtainedAt);
      const remainingMs = Date.parse(entry.expiresAt) - nowMs;
      const due = newSeed || (ageMs > REFRESH_MIN_AGE_MS && remainingMs <= REFRESH_WINDOW_MS);
      if (remainingMs > 0 && due) {
        try {
          await applyRefresh(entry, entry.token, nowMs);
          refreshed = true;
          markDirty();
        } catch (error) {
          if (isExpiredCredential(error)) {
            entry.expiresAt = new Date(nowMs).toISOString();
            markDirty();
          } else if (!newSeed) {
            refreshError = messageOf(error, [entry.token, account.seedToken]);
          }
        }
      }
      return {
        token: entry.token,
        credential: credentialFor(entry.expiresAt, nowMs),
        expiryKnown: entry.expiryKnown,
        refreshed,
        refreshError,
      };
    });
  }

  function invalidate(account) {
    const nowIso = now().toISOString();
    return store.transaction(async (state, markDirty) => {
      const entry = entryOf(state, account.key);
      entry.expiresAt = nowIso;
      markDirty();
      return nowIso;
    });
  }

  async function withToken(account, fn) {
    const session = await ensureFresh(account);
    if (session.credential.state === "expired") {
      throw Object.assign(new TokenExpiredError(account), { expiresAt: session.credential.expiresAt });
    }
    try {
      return await fn(session.token, session);
    } catch (error) {
      if (!isExpiredCredential(error)) throw error;
      const expiresAt = await invalidate(account);
      throw Object.assign(new TokenExpiredError(account), { expiresAt });
    }
  }

  return { ensureFresh, invalidate, withToken };
}
