import { describeFailure, failureNote } from "./errors.js";
import { safeEpochSeconds, safeName } from "./safe.js";
import { currentWindow, DAY_MS, dayPoint, makeSeries } from "./series-util.js";

export const KEYVAULT_API_VERSION = "2025-07-01";
export const EXPIRY_WINDOW_DAYS = 30;

function secretName(id) {
  try {
    const segments = new URL(id).pathname.split("/").filter(Boolean);
    const index = segments.indexOf("secrets");
    return index === -1 ? null : (segments[index + 1] ?? null);
  } catch {
    return null;
  }
}

export async function listSecretMetadata(ctx, vault) {
  const url = `https://${vault}.vault.azure.net/secrets?api-version=${KEYVAULT_API_VERSION}&maxresults=25`;
  const { items, truncated } = await ctx.memo(`secrets|${vault}`, () =>
    ctx.clients.rest.getPaged(url, { resource: "keyvault" })
  );
  const exclude = ctx.settings.keyVaultExclude;
  const nowMs = ctx.now.getTime();
  const secrets = [];
  for (const item of items) {
    const name = typeof item.id === "string" ? secretName(item.id) : null;
    if (!name || (exclude && exclude.test(name))) continue;
    const exp = safeEpochSeconds(item.attributes?.exp);
    secrets.push({
      name: safeName(name),
      enabled: item.attributes?.enabled !== false,
      expiresAt: exp === null ? null : new Date(exp * 1000).toISOString(),
      daysToExpiry: exp === null ? null : Math.floor((exp * 1000 - nowMs) / DAY_MS),
    });
  }
  return { secrets, truncated };
}

export function expiringWithin(secrets, days) {
  return secrets.filter((secret) => secret.enabled && secret.daysToExpiry !== null && secret.daysToExpiry <= days);
}

export function unknownSecretSeries(ctx) {
  const vaults = ctx.config.keyVaults ?? [];
  if (!ctx.isPrimary || vaults.length === 0 || !ctx.clients.rest) return [];
  if (!currentWindow(ctx.fromDate, ctx.toDate, ctx.now).includesToday) return [];
  return vaults.map((vault) =>
    makeSeries("secrets_expiring_30d", "count", { organization: ctx.org, vault }, [dayPoint(ctx.todayKey, null, "unknown")])
  );
}

export async function collectSecrets(ctx) {
  const vaults = ctx.config.keyVaults ?? [];
  if (!ctx.isPrimary || vaults.length === 0 || !ctx.clients.rest) return { series: [], notes: [] };
  const { includesToday } = currentWindow(ctx.fromDate, ctx.toDate, ctx.now);
  if (!includesToday) return { series: [], notes: [] };
  const series = [];
  const notes = [];
  for (const vault of vaults) {
    const countDimensions = { organization: ctx.org, vault };
    try {
      const { secrets, truncated } = await listSecretMetadata(ctx, vault);
      if (truncated) notes.push(`${ctx.label}: key vault ${vault} secret list truncated, some secrets are missing`);
      for (const secret of secrets) {
        series.push(
          makeSeries("secret_days_to_expiry", "days", { organization: ctx.org, vault, secret: secret.name }, [
            dayPoint(ctx.todayKey, secret.daysToExpiry, "complete"),
          ])
        );
      }
      series.push(
        makeSeries("secrets_expiring_30d", "count", countDimensions, [
          dayPoint(ctx.todayKey, expiringWithin(secrets, EXPIRY_WINDOW_DAYS).length, truncated ? "partial" : "complete"),
        ])
      );
    } catch (error) {
      notes.push(failureNote(ctx.label, `key vault ${vault} secrets`, describeFailure(error, "keyvault")));
      series.push(makeSeries("secrets_expiring_30d", "count", countDimensions, [dayPoint(ctx.todayKey, null, "unknown")]));
    }
  }
  return { series, notes };
}
