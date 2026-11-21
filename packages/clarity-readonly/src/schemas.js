import { z } from "zod";
import { DEVICE_VALUES, MAX_COUNT } from "./breakdowns.js";
import { TOTAL_METRICS, metricValue, validateDropped, validateStoredBlocks } from "./clarity.js";
import { DAY_MS, errorClassOf, isRecord, parseInstant, toNumber } from "./util.js";

const Attempt = z.object({
  ok: z.boolean(),
  status: z.number().int().min(100).max(599).nullable(),
});

export function instantOf(value, nowMs) {
  return parseInstant(value, { maxMs: nowMs + DAY_MS });
}

function normalizeDevices(raw) {
  if (raw === null || raw === undefined) return { devices: null, invalid: 0 };
  if (!isRecord(raw)) return { devices: null, invalid: 1 };
  const devices = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!DEVICE_VALUES.has(name)) return { devices: null, invalid: 1 };
    if (value === null) {
      devices[name] = null;
      continue;
    }
    const count = toNumber(value);
    if (count === null || count < 0 || count > MAX_COUNT) return { devices: null, invalid: 1 };
    devices[name] = count;
  }
  return { devices, invalid: 0 };
}

export function normalizeHistoryEntry(raw, nowMs) {
  if (!isRecord(raw) || raw.window !== "last-24h" || !isRecord(raw.totals)) return null;
  const collected = instantOf(raw.collectedAt, nowMs);
  if (collected === null) return null;
  let invalid = 0;
  const totals = {};
  for (const { metric } of TOTAL_METRICS) {
    const result = metricValue(metric, raw.totals[metric]);
    if (result.invalid) invalid += 1;
    totals[metric] = result.value;
  }
  const breakdown = normalizeDevices(raw.devices);
  const dropped = raw.dropped === undefined ? null : validateDropped(raw.dropped);
  if (raw.dropped !== undefined && dropped === null) invalid += 1;
  return {
    entry: { collectedAt: new Date(collected).toISOString(), window: "last-24h", totals, devices: breakdown.devices, dropped },
    invalid: invalid + breakdown.invalid,
  };
}

export function normalizeAttempt(raw, nowMs) {
  const shape = Attempt.safeParse(raw);
  const at = shape.success ? instantOf(raw.at, nowMs) : null;
  if (!shape.success || at === null) return null;
  const error = shape.data.ok ? null : errorClassOf(raw.error);
  return { at: new Date(at).toISOString(), ok: shape.data.ok, status: shape.data.status, error };
}

export function normalizeCache(raw, signature, nowMs) {
  if (!isRecord(raw) || raw.signature !== signature) return null;
  const fetched = instantOf(raw.fetchedAt, nowMs);
  const blocks = validateStoredBlocks(raw.blocks);
  const dropped = validateDropped(raw.dropped);
  if (fetched === null || blocks === null || dropped === null) return null;
  return { fetchedAt: new Date(fetched).toISOString(), blocks, dropped };
}

export function isExhaustedMarker(raw) {
  return isRecord(raw) && raw.purpose === "exhausted";
}
