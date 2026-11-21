import { extractDevices, extractTotals, parseBlocks, unrecognizedBlocksOf } from "./clarity.js";
import { HARD_DAILY_LIMIT } from "./config.js";
import { signatureOf } from "./state.js";
import { SafeError, addDays, localDay, messageOf } from "./util.js";

export const CLAIM_TTL_MS = 600000;
export const FAILURE_BACKOFF_MS = 3 * 3600000;
export const MAX_FAILED_COLLECTIONS_PER_DAY = 2;

export class StateError extends SafeError {
  constructor(message) {
    super(message);
    this.name = "StateError";
  }
}

export class BudgetExceededError extends SafeError {
  constructor(message) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

export function createService({ config, state, clients, now = () => new Date() }) {
  const secrets = config.tokens;

  async function fetchBlocks(entry, params, { allowCache, purpose }) {
    const signature = signatureOf(params);
    let slot;
    try {
      slot = await state.reserve(entry.key, purpose);
    } catch (error) {
      throw new StateError(`cannot reserve a request slot: ${messageOf(error, secrets)}`);
    }
    if (slot === null) {
      const used = await state.usedToday(entry.key);
      const liveLimit = state.liveLimit();
      const cached = allowCache ? await state.readCache(entry.key, signature) : null;
      if (cached) {
        return {
          blocks: cached.blocks,
          dropped: cached.dropped,
          source: "cache",
          fetchedAt: cached.fetchedAt,
          note: `daily request budget exhausted (${used}/${config.dailyBudget}, live queries may use ${liveLimit}), served from cache fetched at ${cached.fetchedAt}`,
        };
      }
      throw new BudgetExceededError(
        `daily request budget exhausted for ${entry.key} (${used}/${config.dailyBudget}, live queries may use ${liveLimit}) and no cached data for this query`
      );
    }
    const at = now().toISOString();
    let parsed;
    try {
      parsed = parseBlocks(await clients[entry.key].getInsights(params), params.dimensions);
    } catch (error) {
      await bestEffort(async () => {
        if (error?.quotaExceeded) await state.exhaust(entry.key);
        await state.writeAttempt(entry.key, { at, ok: false, status: error?.status ?? null, error: messageOf(error, secrets) });
      });
      throw error;
    }
    await bestEffort(async () => {
      await state.writeCache(entry.key, signature, { fetchedAt: at, numOfDays: params.numOfDays, dimensions: params.dimensions, blocks: parsed.blocks, dropped: parsed.dropped });
      await state.writeAttempt(entry.key, { at, ok: true, status: 200, error: null });
    });
    return { blocks: parsed.blocks, dropped: parsed.dropped, source: "live", fetchedAt: at, note: null };
  }

  async function bestEffort(task) {
    try {
      await task();
    } catch {
      return;
    }
  }

  async function failureBackoff(key, today) {
    const failures = await state.failuresSince(key, [today, addDays(today, -1)]);
    const todays = failures.filter((failure) => failure.day === today).length;
    if (todays >= MAX_FAILED_COLLECTIONS_PER_DAY) {
      return `${todays} failed collection attempts today, next try on the next local day`;
    }
    const last = Math.max(...failures.map((failure) => failure.at).filter((at) => !Number.isNaN(at)), Number.NEGATIVE_INFINITY);
    if (now().getTime() - last < FAILURE_BACKOFF_MS) {
      return `last failed attempt at ${new Date(last).toISOString()}, next try after ${new Date(last + FAILURE_BACKOFF_MS).toISOString()}`;
    }
    return null;
  }

  async function runCollection(entry, today) {
    let totalsResult;
    try {
      totalsResult = await fetchBlocks(entry, { numOfDays: 1, dimensions: [] }, { allowCache: false, purpose: "collect-totals" });
    } catch (error) {
      if (error instanceof BudgetExceededError) return { status: "budget_exhausted" };
      return { status: "failed", error: messageOf(error, secrets), local: error instanceof StateError };
    }
    let devices = null;
    let note = null;
    const dropped = { ...totalsResult.dropped };
    const unrecognizedBlocks = new Set(unrecognizedBlocksOf(totalsResult.blocks));
    try {
      const deviceResult = await fetchBlocks(entry, { numOfDays: 1, dimensions: ["Device"] }, { allowCache: false, purpose: "collect-device" });
      devices = extractDevices(deviceResult.blocks);
      for (const field of Object.keys(dropped)) dropped[field] += deviceResult.dropped[field];
      for (const name of unrecognizedBlocksOf(deviceResult.blocks)) unrecognizedBlocks.add(name);
    } catch (error) {
      note = `device breakdown unavailable: ${messageOf(error, secrets)}`;
    }
    const day = addDays(today, -1);
    try {
      await state.writeHistory(entry.key, day, {
        collectedAt: totalsResult.fetchedAt,
        window: "last-24h",
        totals: extractTotals(totalsResult.blocks),
        devices,
        dropped,
        unrecognizedBlocks: [...unrecognizedBlocks],
      });
      await bestEffort(() => state.prune(entry.key, today));
    } catch (error) {
      return { status: "failed", error: messageOf(error, secrets) };
    }
    return { status: "collected", day, devices: devices !== null, note };
  }

  async function isRunning(key, name) {
    const info = await state.claimInfo(key, name);
    return info === null || now().getTime() - info.at < CLAIM_TTL_MS;
  }

  async function claimDay(entry, today) {
    const key = entry.key;
    const yesterday = addDays(today, -1);
    const alreadyCollected = { result: { status: "already_collected", day: today } };
    const inProgress = { result: { status: "in_progress", day: today } };
    if (await state.tryClaim(key, today)) return { name: today };
    if (await state.readHistory(key, yesterday)) return alreadyCollected;
    if (await isRunning(key, today)) return inProgress;
    const retry = `${today}.retry`;
    if (await state.tryClaim(key, retry)) return { name: retry };
    if (await state.readHistory(key, yesterday)) return alreadyCollected;
    if (await isRunning(key, retry)) return inProgress;
    return {
      result: { status: "backoff", day: today, reason: "the collection claim was abandoned twice today, no more retries until the next local day" },
    };
  }

  async function collect(entry) {
    const today = localDay(now(), config.timezone);
    try {
      await state.init();
      if ((await state.claimInfo(entry.key, today)) !== null && (await state.readHistory(entry.key, addDays(today, -1)))) {
        return { status: "already_collected", day: today };
      }
      const reason = await failureBackoff(entry.key, today);
      if (reason !== null) return { status: "backoff", day: today, reason };
      if ((await state.slotsLeft(entry.key)) === 0) return { status: "budget_exhausted" };
      const claim = await claimDay(entry, today);
      if (claim.result) return claim.result;
      const result = await runCollection(entry, today);
      if (result.status === "budget_exhausted" || result.local) await bestEffort(() => state.dropClaim(entry.key, claim.name));
      if (result.status === "failed" && !result.local) await bestEffort(() => state.recordFailure(entry.key, today));
      return result;
    } catch (error) {
      return { status: "failed", error: messageOf(error, secrets) };
    }
  }

  async function status(entry) {
    const days = await state.historyDays(entry.key);
    const lastDay = days[days.length - 1] ?? null;
    const latest = lastDay === null ? null : await state.readHistory(entry.key, lastDay);
    const used = await state.usedToday(entry.key);
    const left = await state.slotsLeft(entry.key);
    const attempt = await state.readAttempt(entry.key);
    const collectedAt = typeof latest?.collectedAt === "string" ? latest.collectedAt : null;
    return {
      key: entry.key,
      project: entry.project,
      requestsToday: used,
      budget: config.dailyBudget,
      budgetLeft: left,
      hardLimit: HARD_DAILY_LIMIT,
      lastCollectedDay: collectedAt === null ? null : localDay(new Date(collectedAt), config.timezone),
      historyDays: days.length,
      firstHistoryDay: days[0] ?? null,
      lastHistoryDay: lastDay,
      latestCollectedAt: collectedAt,
      tokenVerified: attempt?.ok === true,
      tokenRejected: attempt?.ok === false && (attempt.status === 401 || attempt.status === 403),
      lastError: attempt?.ok === false ? attempt.error : null,
    };
  }

  return {
    fetchInsights: (entry, params, options = {}) =>
      fetchBlocks(entry, params, { allowCache: options.allowCache ?? true, purpose: "live" }),
    collectDaily: collect,
    status,
    history: (entry, { from, to }) => state.historyRange(entry.key, from, to),
  };
}
