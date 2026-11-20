import { sha256 } from "./util.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SEGMENT = /^[A-Za-z0-9_.-]+$/;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function count(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function text(value) {
  return typeof value === "string" && value !== "" ? value : null;
}

export function legacySeenSeeds(legacy) {
  const seen = new Set();
  if (!isObject(legacy) || !isObject(legacy.accounts)) return seen;
  for (const entry of Object.values(legacy.accounts)) {
    if (!isObject(entry)) continue;
    if (text(entry.seedHash) !== null) seen.add(entry.seedHash);
    for (const hash of Array.isArray(entry.adoptedSeeds) ? entry.adoptedSeeds : []) if (text(hash) !== null) seen.add(hash);
  }
  return seen;
}

export async function importLegacy(raw, legacy) {
  if (!isObject(legacy) || !isObject(legacy.accounts)) return;
  const at = new Date().toISOString();
  for (const [key, entry] of Object.entries(legacy.accounts)) {
    if (!SEGMENT.test(key) || !isObject(entry)) continue;
    const token = text(entry.token);
    let seq = null;
    if (token !== null) {
      seq = 1;
      await raw.createTokenAt(key, 1, {
        tokenHash: sha256(token),
        token,
        obtainedAt: text(entry.obtainedAt) ?? at,
        expiresAt: text(entry.expiresAt),
        source: "import",
        fromSeq: null,
      });
    }
    const seeds = new Set(Array.isArray(entry.adoptedSeeds) ? entry.adoptedSeeds.filter((item) => typeof item === "string" && SEGMENT.test(item)) : []);
    if (text(entry.seedHash) !== null && SEGMENT.test(entry.seedHash)) seeds.add(entry.seedHash);
    for (const hash of seeds) await raw.exclusive(`seeds/${key}/${hash}`, { at, seq });
    for (const [day, row] of Object.entries(isObject(entry.history) ? entry.history : {})) {
      if (!DAY.test(day) || !isObject(row)) continue;
      await raw.exclusive(`history/${key}/${day}.json`, { followers: count(row.followers), follows: count(row.follows), mediaCount: count(row.mediaCount) });
    }
    for (const [day, row] of Object.entries(isObject(entry.insightsCache) ? entry.insightsCache : {})) {
      if (!DAY.test(day) || !isObject(row)) continue;
      for (const [metric, value] of Object.entries(row)) {
        if (SEGMENT.test(metric) && count(value) !== null) await raw.exclusive(`cache/${key}/daily/${day}.${metric}.json`, { value });
      }
    }
    for (const [id, row] of Object.entries(isObject(entry.mediaCache) ? entry.mediaCache : {})) {
      if (!SEGMENT.test(id) || !isObject(row) || text(row.fetchedAt) === null || text(row.publishedAt) === null || !isObject(row.values)) continue;
      await raw.exclusive(`cache/${key}/media/${id}.json`, {
        fetchedAt: row.fetchedAt,
        publishedAt: row.publishedAt,
        values: { reach: count(row.values.reach), views: count(row.values.views), total_interactions: count(row.values.total_interactions) },
      });
    }
  }
}
