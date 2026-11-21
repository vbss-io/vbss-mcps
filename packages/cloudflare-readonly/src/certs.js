import { floorDays } from "./util.js";
import { CERT_TYPES, enumValue } from "./validate.js";

export const CERT_EXPIRING_DAYS = 14;


export async function fetchCertificatePacks(client, zoneTag) {
  const result = await client.get(`/zones/${encodeURIComponent(zoneTag)}/ssl/certificate_packs`);
  return Array.isArray(result) ? result : [];
}

function packExpiry(pack) {
  const stamps = (Array.isArray(pack?.certificates) ? pack.certificates : [])
    .filter((certificate) => certificate?.status === undefined || String(certificate.status).toLowerCase() === "active")
    .map((certificate) => Date.parse(certificate?.expires_on))
    .filter((stamp) => Number.isFinite(stamp));
  return stamps.length === 0 ? null : Math.min(...stamps);
}

export function summarizeCertificates(packs, nowMs) {
  const byType = new Map();
  for (const pack of packs) {
    if (pack?.status !== undefined && String(pack.status).toLowerCase() !== "active") continue;
    const expiry = packExpiry(pack);
    if (expiry === null) continue;
    const type = enumValue(pack.type, CERT_TYPES);
    const current = byType.get(type);
    if (current === undefined || expiry < current) byType.set(type, expiry);
  }
  return [...byType.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([type, expiry]) => ({
      type,
      expiresAt: new Date(expiry).toISOString(),
      daysToExpiry: floorDays(nowMs, expiry),
    }));
}

export function soonestDays(summary) {
  return summary.length === 0 ? null : Math.min(...summary.map((item) => item.daysToExpiry));
}
