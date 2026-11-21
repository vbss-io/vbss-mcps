import { floorDays } from "./util.js";

export const CERT_EXPIRING_DAYS = 14;

const TYPE_PATTERN = /^[a-z_]{1,32}$/;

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
    const type = TYPE_PATTERN.test(pack.type) ? pack.type : "other";
    const hosts = (Array.isArray(pack.hosts) ? pack.hosts : []).filter((host) => typeof host === "string");
    const current = byType.get(type);
    if (current === undefined || expiry < current.expiry) byType.set(type, { expiry, hosts });
  }
  return [...byType.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([type, entry]) => ({
      type,
      expiresAt: new Date(entry.expiry).toISOString(),
      daysToExpiry: floorDays(nowMs, entry.expiry),
      hosts: entry.hosts.slice(0, 5),
    }));
}

export function soonestDays(summary) {
  return summary.length === 0 ? null : Math.min(...summary.map((item) => item.daysToExpiry));
}
