import { z } from "zod";
import { MAX_COUNT, sanitizeDevice } from "./breakdowns.js";
import { BLOCK_NAMES, RECOGNIZED_DEVICES, TOTAL_METRICS, metricValue, validateDropped, validateStoredBlocks } from "./clarity.js";
import { DAY_MS, errorClassOf, isRecord, parseInstant, toNumber } from "./util.js";

const UnrecognizedBlocks = z.array(z.enum(BLOCK_NAMES)).max(BLOCK_NAMES.length);

const Attempt = z.object({
  ok: z.boolean(),
  status: z.number().int().min(100).max(599).nullable(),
});

export function instantOf(value, nowMs) {
  return parseInstant(value, { maxMs: nowMs + DAY_MS });
}

function normalizeDevices(raw) {
  if (raw === null || raw === undefined) return { devices: null, invalid: 0, remapped: 0 };
  if (!isRecord(raw)) return { devices: null, invalid: 1, remapped: 0 };
  const devices = {};
  let invalid = 0;
  let remapped = 0;
  for (const [name, value] of Object.entries(raw)) {
    const label = sanitizeDevice(name);
    if (label === "other" && name.trim().toLowerCase() !== "other") remapped += 1;
    const count = value === null ? null : toNumber(value);
    const known = Object.hasOwn(devices, label);
    if (value !== null && (count === null || count < 0 || count > MAX_COUNT)) invalid += 1;
    if (count === null || (known && devices[label] === null)) {
      devices[label] = null;
      continue;
    }
    const total = (known ? devices[label] : 0) + count;
    devices[label] = total > MAX_COUNT ? null : total;
  }
  const recognized = Object.keys(devices).some((name) => RECOGNIZED_DEVICES.has(name));
  return { devices: recognized ? devices : null, invalid, remapped };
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
  const names = raw.unrecognizedBlocks === undefined ? { success: true, data: [] } : UnrecognizedBlocks.safeParse(raw.unrecognizedBlocks);
  if (!names.success) invalid += 1;
  return {
    entry: {
      collectedAt: new Date(collected).toISOString(),
      window: "last-24h",
      totals,
      devices: breakdown.devices,
      dropped,
      unrecognizedBlocks: names.success ? names.data : [],
    },
    invalid: invalid + breakdown.invalid,
    remapped: breakdown.remapped,
  };
}

export function normalizeAttempt(raw, nowMs) {
  const shape = Attempt.safeParse(raw);
  const at = shape.success ? instantOf(raw.at, nowMs) : null;
  if (!shape.success || at === null) return null;
  const error = shape.data.ok ? null : errorClassOf(raw.error);
  return { at: new Date(at).toISOString(), ok: shape.data.ok, status: shape.data.status, error };
}

function dimensionsOf(signature) {
  return String(signature).split("|")[1]?.split(",").filter(Boolean) ?? [];
}

export function normalizeCache(raw, signature, nowMs) {
  if (!isRecord(raw) || raw.signature !== signature) return null;
  const fetched = instantOf(raw.fetchedAt, nowMs);
  const blocks = validateStoredBlocks(raw.blocks, dimensionsOf(signature));
  const dropped = validateDropped(raw.dropped);
  if (fetched === null || blocks === null || dropped === null) return null;
  return { fetchedAt: new Date(fetched).toISOString(), blocks, dropped };
}

export function isExhaustedMarker(raw) {
  return isRecord(raw) && Object.keys(raw).length === 1 && raw.purpose === "exhausted";
}
