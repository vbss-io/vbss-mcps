import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createPacing } from "./cost-gate.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: resolve(__dirname, "..", ".env"), quiet: true });

const AUTH_MODES = ["sp", "cli"];

function parseSubscriptionIds(primary, extra) {
  const extras = (extra || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([primary, ...extras])];
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const VAULT_NAME = /^[A-Za-z][A-Za-z0-9-]{2,23}$/;
const RESOURCE_NAME = /^[A-Za-z0-9._()-]{1,90}$/;
const CURRENCY = /^[A-Za-z]{3}$/;

function parseList(raw) {
  return (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseDateKey(name, raw) {
  if (raw === undefined || raw.trim() === "") return null;
  const value = raw.trim();
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!DATE_KEY.test(value) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`${name} must be a valid date in YYYY-MM-DD format`);
  }
  return value;
}

function parseCredit(prefix, env) {
  const start = parseDateKey(`${prefix}CREDIT_START`, env[`${prefix}CREDIT_START`]);
  const end = parseDateKey(`${prefix}CREDIT_END`, env[`${prefix}CREDIT_END`]);
  const rawInitial = env[`${prefix}CREDIT_INITIAL`];
  const rawCurrency = env[`${prefix}CREDIT_CURRENCY`];
  let initial = null;
  if (rawInitial !== undefined && rawInitial.trim() !== "") {
    initial = Number(rawInitial.trim());
    if (!Number.isFinite(initial) || initial <= 0) {
      throw new Error(`${prefix}CREDIT_INITIAL must be a positive number`);
    }
    if (start === null) {
      throw new Error(`${prefix}CREDIT_INITIAL requires ${prefix}CREDIT_START`);
    }
  }
  let currency = null;
  if (rawCurrency !== undefined && rawCurrency.trim() !== "") {
    if (!CURRENCY.test(rawCurrency.trim())) {
      throw new Error(`${prefix}CREDIT_CURRENCY must be a 3-letter currency code`);
    }
    currency = rawCurrency.trim().toUpperCase();
  }
  if (start !== null && end !== null && end < start) {
    throw new Error(`${prefix}CREDIT_END must not be before ${prefix}CREDIT_START`);
  }
  if (start === null && end === null) return null;
  return { start, end, initial, currency };
}

function parseResourceList(name, raw) {
  const entries = parseList(raw);
  for (const entry of entries) {
    const valid = entry.startsWith("/") ? /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/.+/i.test(entry) : RESOURCE_NAME.test(entry);
    if (!valid) throw new Error(`${name} contains an invalid entry, use resource names or full resource ids`);
  }
  return [...new Set(entries)];
}

function parseVaults(name, raw) {
  const entries = parseList(raw);
  for (const entry of entries) {
    if (!VAULT_NAME.test(entry)) throw new Error(`${name} contains an invalid Key Vault name`);
  }
  return [...new Set(entries)];
}

export function loadSettings(env = process.env) {
  const rawTag = env.AZURE_COST_TAG;
  const costTag = rawTag === undefined ? "project" : rawTag.trim() || null;
  if (costTag !== null && (costTag.length > 64 || /[\u0000-\u001f]/.test(costTag))) {
    throw new Error("AZURE_COST_TAG must be a tag key of at most 64 characters");
  }
  let keyVaultExclude = null;
  const rawExclude = env.AZURE_KEYVAULT_EXCLUDE;
  if (rawExclude !== undefined && rawExclude.trim() !== "") {
    try {
      keyVaultExclude = new RegExp(rawExclude.trim(), "i");
    } catch {
      throw new Error("AZURE_KEYVAULT_EXCLUDE is not a valid regular expression");
    }
  }
  return { costTag, costTagExplicit: costTag !== null && rawTag !== undefined, keyVaultExclude, pacing: createPacing() };
}

export const NEUTRAL_SETTINGS = { costTag: null, costTagExplicit: false, keyVaultExclude: null };

export function loadOrganizations() {
  const orgsEnv = process.env.AZURE_ORGS;
  if (!orgsEnv) {
    throw new Error(
      "AZURE_ORGS environment variable is required. Set it to a comma-separated list of organization identifiers."
    );
  }
  const orgKeys = orgsEnv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (orgKeys.length === 0) {
    throw new Error(
      "AZURE_ORGS must contain at least one organization identifier."
    );
  }
  const organizations = new Map();
  for (const key of orgKeys) {
    const prefix = `AZURE_${key.toUpperCase()}_`;
    const authMode = (process.env[`${prefix}AUTH_MODE`] || "sp").trim().toLowerCase();
    if (!AUTH_MODES.includes(authMode)) {
      throw new Error(
        `Organization "${key}" has invalid ${prefix}AUTH_MODE "${process.env[`${prefix}AUTH_MODE`]}". Use "sp" or "cli"`
      );
    }
    const tenantId = process.env[`${prefix}TENANT_ID`];
    const clientId = process.env[`${prefix}CLIENT_ID`];
    const clientSecret = process.env[`${prefix}CLIENT_SECRET`];
    const subscriptionId = process.env[`${prefix}SUBSCRIPTION_ID`];
    const label = process.env[`${prefix}LABEL`] || key;
    if (authMode === "cli") {
      if (!subscriptionId) {
        throw new Error(
          `Organization "${key}" with ${prefix}AUTH_MODE=cli requires ${prefix}SUBSCRIPTION_ID`
        );
      }
    } else if (!tenantId || !clientId || !clientSecret || !subscriptionId) {
      throw new Error(
        `Organization "${key}" requires ${prefix}TENANT_ID, ${prefix}CLIENT_ID, ${prefix}CLIENT_SECRET, and ${prefix}SUBSCRIPTION_ID`
      );
    }
    const subscriptionIds = parseSubscriptionIds(subscriptionId, process.env[`${prefix}SUBSCRIPTION_IDS`]);
    organizations.set(key, {
      key,
      label,
      authMode,
      tenantId,
      clientId,
      clientSecret,
      subscriptionId,
      subscriptionIds,
      credit: parseCredit(prefix, process.env),
      keyVaults: parseVaults(`${prefix}KEYVAULTS`, process.env[`${prefix}KEYVAULTS`]),
      aiResources: parseResourceList(`${prefix}AI_RESOURCES`, process.env[`${prefix}AI_RESOURCES`]),
      vms: parseResourceList(`${prefix}VMS`, process.env[`${prefix}VMS`]),
    });
  }
  return organizations;
}
