import { isAuthError, shapeError } from "./client.js";
import { toMajor } from "./money.js";
import {
  Account,
  appIdOf,
  Balance,
  BalanceTransaction,
  ID_PATTERN,
  Invoice,
  isIdOfKind,
  ListPage,
  LOOKUP_SCHEMAS,
  Payout,
  refIdOf,
  shapeOf,
  sourceKindOf,
  Subscription,
} from "./schemas.js";
import { errorClass, isoOfSeconds, pathSegment } from "./util.js";

export const PAGE_SIZE = 100;
export const MAX_PAGES = 100;
export const DEFAULT_PERMISSIONS = {
  charge: "Charges and Refunds",
  refund: "Charges and Refunds",
  dispute: "Disputes",
  paymentIntent: "PaymentIntents",
  invoice: "Invoices",
  customer: "Customers",
};
const RESOURCE_PATHS = {
  charge: "/v1/charges",
  refund: "/v1/refunds",
  dispute: "/v1/disputes",
  paymentIntent: "/v1/payment_intents",
  invoice: "/v1/invoices",
  customer: "/v1/customers",
};
const ATTRIBUTED_CATEGORIES = new Set(["charge", "charge_failure", "refund", "refund_failure", "dispute", "dispute_reversal"]);

export { appIdOf };

function resourceName(kind) {
  return RESOURCE_PATHS[kind].slice("/v1/".length);
}

export async function fetchAll(client, path, params = {}, { maxPages = MAX_PAGES, limit = Infinity, rowSchema, resource, onInvalid = "throw" } = {}) {
  const items = [];
  let cursor = null;
  let pages = 0;
  let seen = 0;
  let invalid = 0;
  let truncated = false;
  for (;;) {
    const body = shapeOf(
      ListPage,
      await client.get(path, { ...params, limit: Math.min(PAGE_SIZE, limit - seen), starting_after: cursor }),
      resource
    );
    pages += 1;
    for (const row of body.data) {
      seen += 1;
      const parsed = rowSchema.safeParse(row);
      if (parsed.success) {
        items.push(parsed.data);
      } else if (onInvalid === "skip") {
        invalid += 1;
      } else {
        throw shapeError(resource);
      }
    }
    if (!body.has_more) break;
    const lastRow = body.data[body.data.length - 1];
    const last = typeof lastRow?.id === "string" && ID_PATTERN.test(lastRow.id) ? lastRow.id : null;
    if (last === null || last === cursor || seen >= limit || pages >= maxPages) {
      truncated = true;
      break;
    }
    cursor = last;
  }
  return { items, truncated, pages, invalid };
}

export function createdFilter(fromSeconds, untilSecondsExclusive) {
  return { gte: fromSeconds, lt: untilSecondsExclusive };
}

export async function fetchBalance(client) {
  const balance = shapeOf(Balance, await client.get("/v1/balance"), "balance");
  const map = (entries) => entries.map((entry) => ({ currency: entry.currency, amount: toMajor(entry.amount, entry.currency) }));
  return { livemode: balance.livemode, available: map(balance.available), pending: map(balance.pending) };
}

export async function fetchAccountInfo(client) {
  const account = shapeOf(Account, await client.get("/v1/account"), "account");
  return { country: account.country ?? null, defaultCurrency: account.default_currency ?? null };
}

export function fetchBalanceTransactions(client, { fromSeconds, untilSeconds, type = null, limit = Infinity, maxPages = MAX_PAGES, onInvalid = "throw" }) {
  return fetchAll(
    client,
    "/v1/balance_transactions",
    { created: createdFilter(fromSeconds, untilSeconds), type, expand: ["data.source"] },
    { limit, maxPages, rowSchema: BalanceTransaction, resource: "balance_transactions", onInvalid }
  );
}

export function fetchPayouts(client, { fromSeconds, untilSeconds, limit = Infinity, maxPages = MAX_PAGES, onInvalid = "throw" }) {
  return fetchAll(client, "/v1/payouts", { created: createdFilter(fromSeconds, untilSeconds) }, { limit, maxPages, rowSchema: Payout, resource: "payouts", onInvalid });
}

export function fetchSubscriptions(client, { maxPages = MAX_PAGES } = {}) {
  return fetchAll(client, "/v1/subscriptions", { status: "all" }, { maxPages, rowSchema: Subscription, resource: "subscriptions" });
}

export function fetchInvoices(client, { fromSeconds, untilSeconds, maxPages = MAX_PAGES }) {
  return fetchAll(client, "/v1/invoices", { created: createdFilter(fromSeconds, untilSeconds) }, { maxPages, rowSchema: Invoice, resource: "invoices" });
}

function appFromInvoice(invoice) {
  return (
    appIdOf(invoice?.subscription_details?.metadata) ??
    appIdOf(invoice?.parent?.subscription_details?.metadata) ??
    appIdOf(invoice?.metadata)
  );
}

export function createResolver(client, { permissions = DEFAULT_PERMISSIONS, appProjects = {} } = {}) {
  const cache = new Map();
  const affected = new Map();
  let current = null;
  const unmapped = new Map();

  function noteFailure(kind, failure) {
    const label = `${kind}|${failure}`;
    if (current !== null && !current.failures.has(label)) {
      current.failures.add(label);
      affected.set(label, (affected.get(label) ?? 0) + 1);
    }
  }

  function claim(candidate) {
    if (candidate === null) return null;
    if (Object.hasOwn(appProjects, candidate)) return candidate;
    if (current !== null) current.unmapped = true;
    return null;
  }

  async function lookup(kind, id) {
    const key = `${kind}:${id}`;
    if (!cache.has(key)) {
      try {
        const body = await client.get(`${RESOURCE_PATHS[kind]}/${pathSegment(id)}`);
        cache.set(key, { value: shapeOf(LOOKUP_SCHEMAS[kind], body, resourceName(kind)), failure: null });
      } catch (error) {
        if (isAuthError(error)) throw error;
        cache.set(key, { value: null, failure: errorClass(error, { permission: permissions[kind] }) });
      }
    }
    const entry = cache.get(key);
    if (entry.failure !== null) noteFailure(kind, entry.failure);
    return entry.value;
  }

  async function load(kind, ref) {
    if (ref === null || ref === undefined) return null;
    if (typeof ref === "object") {
      const parsed = LOOKUP_SCHEMAS[kind].safeParse(ref);
      if (parsed.success) return parsed.data;
      noteFailure(kind, `unrecognized response shape (${resourceName(kind)})`);
      return null;
    }
    if (!isIdOfKind(kind, ref)) {
      noteFailure(kind, "invalid reference");
      return null;
    }
    return lookup(kind, ref);
  }

  async function fromRefs({ metadata = null, paymentIntent = null, invoice = null, customer = null }) {
    const direct = claim(appIdOf(metadata));
    if (direct !== null) return direct;
    const intent = await load("paymentIntent", paymentIntent);
    const viaIntent = claim(appIdOf(intent?.metadata));
    if (viaIntent !== null) return viaIntent;
    const invoiceObject = await load("invoice", invoice ?? intent?.invoice ?? null);
    const viaInvoice = claim(appFromInvoice(invoiceObject));
    if (viaInvoice !== null) return viaInvoice;
    const customerObject = await load("customer", customer ?? invoiceObject?.customer ?? intent?.customer ?? null);
    return claim(appIdOf(customerObject?.metadata));
  }

  function fromCharge(charge) {
    return fromRefs({
      metadata: charge.metadata,
      paymentIntent: charge.payment_intent,
      invoice: charge.invoice,
      customer: charge.customer,
    });
  }

  async function fromChargeRelated(entity) {
    if (refIdOf(entity.charge) !== null) {
      const charge = await load("charge", entity.charge);
      const viaCharge = charge === null ? null : await fromCharge(charge);
      if (viaCharge !== null) return viaCharge;
    }
    return fromRefs({ paymentIntent: entity.payment_intent, customer: entity.customer });
  }

  async function transactionApp(txn) {
    if (!ATTRIBUTED_CATEGORIES.has(txn?.reporting_category) || !txn.source) return null;
    const kind = sourceKindOf(txn.source);
    if (kind === null) return null;
    const source = await load(kind, txn.source);
    if (source === null) return null;
    return kind === "charge" ? fromCharge(source) : fromChargeRelated(source);
  }

  async function invoiceApp(invoice) {
    const direct = claim(appFromInvoice(invoice));
    if (direct !== null) return direct;
    return fromRefs({ customer: invoice.customer });
  }

  async function subscriptionApp(subscription) {
    const direct = claim(appIdOf(subscription.metadata));
    if (direct !== null) return direct;
    return fromRefs({ customer: subscription.customer });
  }

  function scoped(resolve, itemLabel) {
    return async (item) => {
      current = { failures: new Set(), unmapped: false };
      try {
        const app = await resolve(item);
        if (app === null && current.unmapped) unmapped.set(itemLabel, (unmapped.get(itemLabel) ?? 0) + 1);
        return app;
      } finally {
        current = null;
      }
    };
  }

  function warnings() {
    const lines = [...affected.entries()].map(([label, count]) => {
      const [kind, failure] = label.split("|");
      return `${kind} lookup failed (${failure}), app attribution fell back for ${count} item${count === 1 ? "" : "s"}`;
    });
    for (const [itemLabel, count] of unmapped) {
      lines.push(`${count} ${itemLabel}${count === 1 ? "" : "s"} with an appId outside STRIPE_APP_PROJECTS left unattributed`);
    }
    return lines.sort();
  }

  return {
    appOfTransaction: scoped(transactionApp, "balance transaction"),
    appOfInvoice: scoped(invoiceApp, "invoice"),
    appOfSubscription: scoped(subscriptionApp, "subscription"),
    warnings,
  };
}

export function publicTransaction(txn, app, project) {
  return {
    id: txn.id,
    type: txn.type,
    reporting_category: txn.reporting_category,
    amount: toMajor(txn.amount, txn.currency),
    fee: toMajor(txn.fee, txn.currency),
    net: toMajor(txn.net, txn.currency),
    currency: txn.currency,
    created: isoOfSeconds(txn.created),
    available_on: isoOfSeconds(txn.available_on),
    status: txn.status,
    app,
    project,
  };
}

export function publicPayout(payout) {
  return {
    id: payout.id,
    amount: toMajor(payout.amount, payout.currency),
    currency: payout.currency,
    arrival_date: isoOfSeconds(payout.arrival_date),
    status: payout.status,
  };
}
