import { extractDevices, extractTotals, parseBlocks } from "./clarity.js";
import { HARD_DAILY_LIMIT } from "./config.js";
import { MAX_CACHE_ENTRIES, MAX_HISTORY_DAYS, projectOf } from "./store.js";
import { addDays, localDay, messageOf, utcDay } from "./util.js";

export const CLAIM_TTL_MS = 300000;
export const FAILURE_BACKOFF_MS = 3 * 3600000;
export const MAX_FAILED_COLLECTIONS_PER_DAY = 2;

export class BudgetExceededError extends Error {
  constructor(message) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

function signatureOf({ numOfDays, dimensions }) {
  return `${numOfDays}|${dimensions.join(",")}`;
}

function trimHistory(history) {
  const days = Object.keys(history).sort();
  for (const day of days.slice(0, Math.max(0, days.length - MAX_HISTORY_DAYS))) delete history[day];
}

function trimCache(cache) {
  const keys = Object.keys(cache).sort((a, b) => cache[a].fetchedAt.localeCompare(cache[b].fetchedAt));
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_CACHE_ENTRIES))) delete cache[key];
}

function resetLedgerIfNewDay(ps, today) {
  if (ps.ledger.day !== today) ps.ledger = { day: today, count: 0 };
}

export function createService({ config, store, clients, now = () => new Date() }) {
  const secrets = config.tokens;

  async function fetchBlocks(entry, params, { allowCache }) {
    const signature = signatureOf(params);
    const reservation = await store.update((state) => {
      const ps = projectOf(state, entry.key);
      resetLedgerIfNewDay(ps, utcDay(now()));
      if (ps.ledger.count >= config.dailyBudget) {
        return { allowed: false, count: ps.ledger.count, cached: allowCache ? ps.cache[signature] : undefined };
      }
      ps.ledger.count += 1;
      return { allowed: true };
    });
    if (!reservation.allowed) {
      if (reservation.cached) {
        return {
          blocks: reservation.cached.blocks,
          source: "cache",
          fetchedAt: reservation.cached.fetchedAt,
          note: `daily request budget exhausted (${reservation.count}/${config.dailyBudget}), served from cache fetched at ${reservation.cached.fetchedAt}`,
        };
      }
      throw new BudgetExceededError(
        `daily request budget exhausted for ${entry.key} (${reservation.count}/${config.dailyBudget}) and no cached data for this query`
      );
    }
    const at = now().toISOString();
    let blocks;
    try {
      blocks = parseBlocks(await clients[entry.key].getInsights(params));
    } catch (error) {
      await store.update((state) => {
        const ps = projectOf(state, entry.key);
        resetLedgerIfNewDay(ps, utcDay(now()));
        if (error?.quotaExceeded) ps.ledger.count = Math.max(ps.ledger.count, HARD_DAILY_LIMIT);
        ps.lastAttempt = { at, ok: false, status: error?.status ?? null, error: messageOf(error, secrets) };
      });
      throw error;
    }
    await store.update((state) => {
      const ps = projectOf(state, entry.key);
      ps.cache[signature] = { fetchedAt: at, numOfDays: params.numOfDays, dimensions: params.dimensions, blocks };
      trimCache(ps.cache);
      ps.lastAttempt = { at, ok: true, status: 200, error: null };
    });
    return { blocks, source: "live", fetchedAt: at, note: null };
  }

  async function claimCollection(entry, today) {
    return store.update((state) => {
      const ps = projectOf(state, entry.key);
      if (ps.lastCollectedDay === today) return { state: "already_collected" };
      const failures = ps.failures;
      if (failures) {
        const lastAt = Date.parse(failures.lastAt);
        if (failures.day === today && failures.count >= MAX_FAILED_COLLECTIONS_PER_DAY) {
          return { state: "backoff", reason: `${failures.count} failed collection attempts today, next try on the next local day` };
        }
        if (now().getTime() - lastAt < FAILURE_BACKOFF_MS) {
          return { state: "backoff", reason: `last failed attempt at ${failures.lastAt}, next try after ${new Date(lastAt + FAILURE_BACKOFF_MS).toISOString()}` };
        }
      }
      const claim = ps.collection;
      if (claim && claim.day === today && now().getTime() - Date.parse(claim.startedAt) < CLAIM_TTL_MS) {
        return { state: "in_progress" };
      }
      ps.collection = { day: today, startedAt: now().toISOString() };
      return { state: "claimed" };
    });
  }

  async function settleClaim(entry, today, failed) {
    try {
      await store.update((state) => {
        const ps = projectOf(state, entry.key);
        if (ps.collection?.day === today) ps.collection = null;
        if (failed) {
          const sameDay = ps.failures?.day === today;
          ps.failures = { day: today, count: sameDay ? ps.failures.count + 1 : 1, lastAt: now().toISOString() };
        }
      });
    } catch {
      return;
    }
  }

  async function runCollection(entry, today) {
    let totalsResult;
    try {
      totalsResult = await fetchBlocks(entry, { numOfDays: 1, dimensions: [] }, { allowCache: false });
    } catch (error) {
      if (error instanceof BudgetExceededError) return { status: "budget_exhausted" };
      return { status: "failed", error: messageOf(error, secrets) };
    }
    let devices = null;
    let note = null;
    try {
      const deviceResult = await fetchBlocks(entry, { numOfDays: 1, dimensions: ["Device"] }, { allowCache: false });
      devices = extractDevices(deviceResult.blocks);
    } catch (error) {
      note = `device breakdown unavailable: ${messageOf(error, secrets)}`;
    }
    const day = addDays(today, -1);
    try {
      await store.update((state) => {
        const ps = projectOf(state, entry.key);
        ps.history[day] = {
          collectedAt: totalsResult.fetchedAt,
          window: "last-24h",
          totals: extractTotals(totalsResult.blocks),
          devices,
        };
        trimHistory(ps.history);
        ps.lastCollectedDay = today;
        ps.collection = null;
        ps.failures = null;
      });
    } catch (error) {
      return { status: "failed", error: messageOf(error, secrets) };
    }
    return { status: "collected", day, devices: devices !== null, note };
  }

  async function collect(entry) {
    const today = localDay(now(), config.timezone);
    let claim;
    try {
      claim = await claimCollection(entry, today);
    } catch (error) {
      return { status: "failed", error: messageOf(error, secrets) };
    }
    if (claim.state === "already_collected") return { status: "already_collected", day: today };
    if (claim.state === "in_progress") return { status: "in_progress", day: today };
    if (claim.state === "backoff") return { status: "backoff", day: today, reason: claim.reason };
    const result = await runCollection(entry, today);
    if (result.status !== "collected") await settleClaim(entry, today, result.status === "failed");
    return result;
  }

  async function status(entry) {
    const ps = projectOf(await store.read(), entry.key);
    const used = ps.ledger.day === utcDay(now()) ? ps.ledger.count : 0;
    const days = Object.keys(ps.history).sort();
    const lastDay = days[days.length - 1] ?? null;
    return {
      key: entry.key,
      project: entry.project,
      requestsToday: used,
      budget: config.dailyBudget,
      budgetLeft: Math.max(0, config.dailyBudget - used),
      hardLimit: HARD_DAILY_LIMIT,
      lastCollectedDay: ps.lastCollectedDay,
      historyDays: days.length,
      firstHistoryDay: days[0] ?? null,
      lastHistoryDay: lastDay,
      latestCollectedAt: lastDay === null ? null : ps.history[lastDay].collectedAt,
      tokenVerified: ps.lastAttempt?.ok === true,
      tokenRejected: ps.lastAttempt?.ok === false && (ps.lastAttempt.status === 401 || ps.lastAttempt.status === 403),
      lastError: ps.lastAttempt?.ok === false ? ps.lastAttempt.error : null,
    };
  }

  async function history(entry) {
    return projectOf(await store.read(), entry.key).history;
  }

  return {
    fetchInsights: (entry, params, options = {}) => fetchBlocks(entry, params, { allowCache: options.allowCache ?? true }),
    collectDaily: (entry) => store.exclusive(() => collect(entry)),
    status,
    history,
  };
}
