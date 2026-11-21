import { z } from "zod";
import { compareRows, ignoredNote, majorRow, projectFor } from "./ledger.js";
import { collectRevenue, collectSubscriptions, rangeSeconds, summarizeSubscriptions } from "./revenue.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import {
  createResolver,
  fetchAccountInfo,
  fetchBalance,
  fetchBalanceTransactions,
  fetchPayouts,
  publicPayout,
  publicTransaction,
} from "./stripe.js";
import { toMajor } from "./money.js";
import { errorClass, errorResult, parseRange, redact, textResult, truncatedResult, UNATTRIBUTED, ValidationError } from "./util.js";

const SAFE_NAME = /^[A-Za-z0-9_.-]{1,40}$/;

function selectAccounts(config, name) {
  if (name === undefined) return config.accounts;
  const found = config.accounts.find((account) => account.key === name || account.label === name);
  if (!found) {
    throw new ValidationError(`Account ${SAFE_NAME.test(name) ? `"${name}"` : "name"} is not configured. Configured: ${config.accounts.map((account) => account.key).join(", ")}`);
  }
  return [found];
}

const accountArg = z.string().optional().describe("Account key from STRIPE_ACCOUNTS (default: every configured account)");

export function registerTools(server, { config, clients, now = () => new Date() }) {
  const secrets = config.accounts.map((account) => account.apiKey);
  const failure = (error) => errorResult(redact(errorClass(error), secrets));
  const clean = (error) => redact(errorClass(error), secrets);

  async function perAccount(accountName, handler) {
    const results = [];
    for (const account of selectAccounts(config, accountName)) {
      try {
        results.push({ account: account.key, label: account.label, ...(await handler(account, clients[account.key])) });
      } catch (error) {
        results.push({ account: account.key, label: account.label, error: clean(error) });
      }
    }
    return results;
  }

  server.tool(
    "list_accounts",
    "Lists the Stripe accounts configured in STRIPE_ACCOUNTS: key, label, key mode (live or test), account country and default currency. Nothing else about the account is returned.",
    {},
    async () => {
      const accounts = [];
      for (const account of config.accounts) {
        const entry = { key: account.key, label: account.label, mode: account.mode, country: null, defaultCurrency: null };
        try {
          Object.assign(entry, await fetchAccountInfo(clients[account.key]));
        } catch (error) {
          entry.error = clean(error);
        }
        accounts.push(entry);
      }
      return textResult({ accounts });
    }
  );

  server.tool(
    "get_balance",
    "Available and pending Stripe balance per currency, in major units (for example 12.34 BRL).",
    { account: accountArg },
    async ({ account }) => {
      try {
        return textResult({ accounts: await perAccount(account, (_, client) => fetchBalance(client)) });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "revenue_summary",
    "Money that really comes in, grouped by month or day, currency and app (metadata.appId): gross, refunds, disputes, Stripe fees and net, plus payouts per period and currency. Amounts are in major units. Refunds and disputes inherit the app of their original charge. Money whose app cannot be resolved is reported as app unattributed.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-08-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
      groupBy: z.enum(["month", "day"]).default("month").describe("Period bucket in STRIPE_TIMEZONE"),
      account: accountArg,
    },
    async ({ from, to, groupBy, account }) => {
      try {
        const range = parseRange(from, to);
        const accounts = await perAccount(account, async (entry, client) => {
          const data = await collectRevenue(client, config, range, groupBy);
          const notes = [...data.warnings];
          if (data.truncated) notes.push(`balance transaction list truncated after ${data.transactionCount} items, older periods are partial`);
          const ignored = ignoredNote(data.ignored);
          if (ignored !== null) notes.push(ignored);
          return {
            rows: data.rows
              .map((row) => ({ ...majorRow(row), project: projectFor(config, entry, row.app === UNATTRIBUTED ? null : row.app) }))
              .sort(compareRows),
            payouts: data.payouts
              .map((row) => ({ period: row.bucket, currency: row.currency, payouts: toMajor(row.payouts, row.currency) }))
              .sort(compareRows),
            notes: notes.map((note) => redact(note, secrets)),
          };
        });
        return truncatedResult({ from: range.from, to: range.to, groupBy, timeZone: config.timeZone, accounts });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "list_balance_transactions",
    "Balance transactions in a date range (newest first), sanitized: id, type, reporting_category, amount, fee, net (major units), currency, created, available_on, status and the resolved app and project. No descriptions, customers or personal data.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-11-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
      type: z.string().regex(/^[a-z_]+$/).optional().describe("Balance transaction type filter, e.g. charge, refund, payout"),
      limit: z.number().int().min(1).max(100).default(25).describe("Maximum transactions per account"),
      account: accountArg,
    },
    async ({ from, to, type, limit, account }) => {
      try {
        const range = parseRange(from, to);
        const accounts = await perAccount(account, async (entry, client) => {
          const { fromSeconds, untilSeconds } = rangeSeconds(range, config.timeZone);
          const result = await fetchBalanceTransactions(client, { fromSeconds, untilSeconds, type: type ?? null, limit, maxPages: 1, onInvalid: "skip" });
          const resolver = createResolver(client, { appProjects: config.appProjects });
          const transactions = [];
          for (const txn of result.items) {
            const app = await resolver.appOfTransaction(txn);
            transactions.push(publicTransaction(txn, app ?? UNATTRIBUTED, projectFor(config, entry, app)));
          }
          const notes = resolver.warnings();
          if (result.invalid > 0) notes.push(`${result.invalid} balance transaction${result.invalid === 1 ? "" : "s"} with an unrecognized shape were left out`);
          return { count: transactions.length, moreAvailable: result.truncated, transactions, notes: notes.map((note) => redact(note, secrets)) };
        });
        return truncatedResult({ accounts });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "list_payouts",
    "Payouts created in a date range (newest first): id, amount (major units), currency, arrival_date, status.",
    {
      from: z.string().describe("Start date (ISO)"),
      to: z.string().describe("End date (ISO)"),
      limit: z.number().int().min(1).max(100).default(50).describe("Maximum payouts per account"),
      account: accountArg,
    },
    async ({ from, to, limit, account }) => {
      try {
        const range = parseRange(from, to);
        const accounts = await perAccount(account, async (_, client) => {
          const { fromSeconds, untilSeconds } = rangeSeconds(range, config.timeZone);
          const result = await fetchPayouts(client, { fromSeconds, untilSeconds, limit, maxPages: 1, onInvalid: "skip" });
          const notes = result.invalid > 0 ? [`${result.invalid} payout${result.invalid === 1 ? "" : "s"} with an unrecognized shape were left out`] : [];
          return { count: result.items.length, moreAvailable: result.truncated, payouts: result.items.map(publicPayout), notes };
        });
        return truncatedResult({ accounts });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "subscriptions_summary",
    "Subscription health: counts by status, by app and by price interval, and MRR per currency per app. MRR counts active (paying) subscriptions only; trialing and past_due are not in MRR and are counted separately (unit_amount x quantity normalized to a month; discounts are not applied; mrr is null when an active price is tiered, metered or has no unit amount). Amounts in major units.",
    { account: accountArg },
    async ({ account }) => {
      try {
        const accounts = [];
        for (const entry of selectAccounts(config, account)) {
          try {
            accounts.push(summarizeSubscriptions(config, entry, await collectSubscriptions(clients[entry.key], config)));
          } catch (error) {
            accounts.push({ account: entry.key, label: entry.label, error: clean(error) });
          }
        }
        return truncatedResult({ accounts });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: key validity and restriction, which resources the key can read (with the missing permission named) and the latest balance transaction date, per account.",
    {},
    async () => {
      try {
        return textResult(await collectSourceHealth({ config, clients }, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_snapshot",
    "Source contract v1 snapshot: monthly gross, refunds, disputes, fees, net and payouts (per currency), new and canceled subscriptions, failed invoice payments, and today's active subscriptions and MRR, per account, currency and project.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-08-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        return textResult(await collectSourceSnapshot({ config, clients }, { from, to }, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );
}
