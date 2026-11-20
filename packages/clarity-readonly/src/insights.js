import { extractDevices, extractTotals, parseBlocks } from "./clarity.js";
import { HARD_DAILY_LIMIT } from "./config.js";
import { MAX_CACHE_ENTRIES, MAX_HISTORY_DAYS } from "./store.js";
import { addDays, localDay, messageOf, utcDay } from "./util.js";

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

export function createService({ config, store, clients, now = () => new Date() }) {
  const secrets = config.tokens;

  function usedToday(ps) {
    return ps.ledger.day === utcDay(now()) ? ps.ledger.count : 0;
  }

  async function fetchBlocks(entry, params, { allowCache }) {
    const ps = await store.project(entry.key);
    const signature = signatureOf(params);
    const today = utcDay(now());
    if (ps.ledger.day !== today) ps.ledger = { day: today, count: 0 };
    if (ps.ledger.count >= config.dailyBudget) {
      const cached = allowCache ? ps.cache[signature] : undefined;
      if (cached) {
        return {
          blocks: cached.blocks,
          source: "cache",
          fetchedAt: cached.fetchedAt,
          note: `daily request budget exhausted (${ps.ledger.count}/${config.dailyBudget}), served from cache fetched at ${cached.fetchedAt}`,
        };
      }
      throw new BudgetExceededError(
        `daily request budget exhausted for ${entry.key} (${ps.ledger.count}/${config.dailyBudget}) and no cached data for this query`
      );
    }
    ps.ledger.count += 1;
    await store.save();
    const at = now().toISOString();
    try {
      const payload = await clients[entry.key].getInsights(params);
      const blocks = parseBlocks(payload);
      ps.cache[signature] = { fetchedAt: at, numOfDays: params.numOfDays, dimensions: params.dimensions, blocks };
      trimCache(ps.cache);
      ps.lastAttempt = { at, ok: true, status: 200, error: null };
      await store.save();
      return { blocks, source: "live", fetchedAt: at, note: null };
    } catch (error) {
      if (error?.quotaExceeded) ps.ledger.count = Math.max(ps.ledger.count, HARD_DAILY_LIMIT);
      ps.lastAttempt = { at, ok: false, status: error?.status ?? null, error: messageOf(error, secrets) };
      await store.save();
      throw error;
    }
  }

  async function collect(entry) {
    const ps = await store.project(entry.key);
    const today = localDay(now(), config.timezone);
    if (ps.lastCollectedDay === today) return { status: "already_collected", day: today };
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
    ps.history[day] = {
      collectedAt: totalsResult.fetchedAt,
      window: "last-24h",
      totals: extractTotals(totalsResult.blocks),
      devices,
    };
    trimHistory(ps.history);
    ps.lastCollectedDay = today;
    await store.save();
    return { status: "collected", day, devices: devices !== null, note };
  }

  async function status(entry) {
    const ps = await store.project(entry.key);
    const used = usedToday(ps);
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
    const ps = await store.project(entry.key);
    return structuredClone(ps.history);
  }

  return {
    fetchInsights: (entry, params, options = {}) =>
      store.exclusive(() => fetchBlocks(entry, params, { allowCache: options.allowCache ?? true })),
    collectDaily: (entry) => store.exclusive(() => collect(entry)),
    status: (entry) => store.exclusive(() => status(entry)),
    history: (entry) => store.exclusive(() => history(entry)),
  };
}
