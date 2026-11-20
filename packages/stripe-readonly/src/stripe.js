import { isAuthError } from "./client.js";
import { normalizeCurrency, toMajor } from "./money.js";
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
const APP_ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const RESOURCE_PATHS = {
  charge: "/v1/charges",
  refund: "/v1/refunds",
  dispute: "/v1/disputes",
  paymentIntent: "/v1/payment_intents",
  invoice: "/v1/invoices",
  customer: "/v1/customers",
};
const ATTRIBUTED_CATEGORIES = new Set(["charge", "charge_failure", "refund", "refund_failure", "dispute", "dispute_reversal"]);

export async function fetchAll(client, path, params = {}, { maxPages = MAX_PAGES, limit = Infinity } = {}) {
  const items = [];
  let cursor = null;
  let pages = 0;
  let truncated = false;
  for (;;) {
    const page = await client.get(path, {
      ...params,
      limit: Math.min(PAGE_SIZE, limit - items.length),
      starting_after: cursor,
    });
    pages += 1;
    const data = Array.isArray(page?.data) ? page.data : [];
    items.push(...data);
    if (page?.has_more !== true) break;
    const last = data[data.length - 1]?.id ?? null;
    if (last === null || last === cursor || items.length >= limit || pages >= maxPages) {
      truncated = true;
      break;
    }
    cursor = last;
  }
  return { items, truncated, pages };
}

export function createdFilter(fromSeconds, untilSecondsExclusive) {
  return { gte: fromSeconds, lt: untilSecondsExclusive };
}

export async function fetchBalance(client) {
  const balance = await client.get("/v1/balance");
  const map = (entries) =>
    (Array.isArray(entries) ? entries : []).map((entry) => {
      const currency = normalizeCurrency(entry.currency);
      return { currency, amount: toMajor(entry.amount ?? 0, currency) };
    });
  return { livemode: balance?.livemode === true, available: map(balance?.available), pending: map(balance?.pending) };
}

export async function fetchAccountInfo(client) {
  const account = await client.get("/v1/account");
  return { country: account?.country ?? null, defaultCurrency: normalizeCurrency(account?.default_currency) };
}

export function fetchBalanceTransactions(client, { fromSeconds, untilSeconds, type = null, limit = Infinity, maxPages = MAX_PAGES }) {
  return fetchAll(
    client,
    "/v1/balance_transactions",
    { created: createdFilter(fromSeconds, untilSeconds), type, expand: ["data.source"] },
    { limit, maxPages }
  );
}

export function fetchPayouts(client, { fromSeconds, untilSeconds, limit = Infinity, maxPages = MAX_PAGES }) {
  return fetchAll(client, "/v1/payouts", { created: createdFilter(fromSeconds, untilSeconds) }, { limit, maxPages });
}

export function fetchSubscriptions(client, { maxPages = MAX_PAGES } = {}) {
  return fetchAll(client, "/v1/subscriptions", { status: "all" }, { maxPages });
}

export function fetchInvoices(client, { fromSeconds, untilSeconds, maxPages = MAX_PAGES }) {
  return fetchAll(client, "/v1/invoices", { created: createdFilter(fromSeconds, untilSeconds) }, { maxPages });
}

export function appIdOf(metadata) {
  const value = metadata?.appId;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return APP_ID_PATTERN.test(trimmed) ? trimmed : null;
}

function appFromInvoice(invoice) {
  return (
    appIdOf(invoice?.subscription_details?.metadata) ??
    appIdOf(invoice?.parent?.subscription_details?.metadata) ??
    appIdOf(invoice?.metadata)
  );
}

function idOf(ref) {
  if (typeof ref === "string") return ref;
  return ref?.id ?? null;
}

function kindOfSource(source) {
  if (source !== null && typeof source === "object") return source.object ?? null;
  const id = typeof source === "string" ? source : "";
  if (id.startsWith("ch_") || id.startsWith("py_")) return "charge";
  if (id.startsWith("re_") || id.startsWith("pyr_")) return "refund";
  if (id.startsWith("dp_") || id.startsWith("du_")) return "dispute";
  return null;
}

export function createResolver(client, { permissions = DEFAULT_PERMISSIONS } = {}) {
  const cache = new Map();
  const affected = new Map();
  let current = null;

  function noteFailure(kind, failure) {
    const label = `${kind}|${failure}`;
    if (current !== null && !current.has(label)) {
      current.add(label);
      affected.set(label, (affected.get(label) ?? 0) + 1);
    }
  }

  async function lookup(kind, id) {
    const key = `${kind}:${id}`;
    if (!cache.has(key)) {
      try {
        cache.set(key, { value: await client.get(`${RESOURCE_PATHS[kind]}/${pathSegment(id)}`), failure: null });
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
    if (typeof ref === "object") return ref;
    return lookup(kind, ref);
  }

  async function fromRefs({ metadata = null, paymentIntent = null, invoice = null, customer = null }) {
    const direct = appIdOf(metadata);
    if (direct !== null) return direct;
    const intent = await load("paymentIntent", paymentIntent);
    const viaIntent = appIdOf(intent?.metadata);
    if (viaIntent !== null) return viaIntent;
    const invoiceObject = await load("invoice", invoice ?? intent?.invoice ?? null);
    const viaInvoice = appFromInvoice(invoiceObject);
    if (viaInvoice !== null) return viaInvoice;
    const customerObject = await load("customer", customer ?? invoiceObject?.customer ?? intent?.customer ?? null);
    return appIdOf(customerObject?.metadata);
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
    const chargeId = idOf(entity.charge);
    if (chargeId !== null) {
      const charge = await load("charge", entity.charge);
      const viaCharge = charge === null ? null : await fromCharge(charge);
      if (viaCharge !== null) return viaCharge;
    }
    return fromRefs({ paymentIntent: entity.payment_intent, customer: entity.customer });
  }

  async function transactionApp(txn) {
    if (!ATTRIBUTED_CATEGORIES.has(txn?.reporting_category) || !txn.source) return null;
    const kind = kindOfSource(txn.source);
    if (kind === null) return null;
    const source = await load(kind, txn.source);
    if (source === null) return null;
    return kind === "charge" ? fromCharge(source) : fromChargeRelated(source);
  }

  async function invoiceApp(invoice) {
    const direct = appFromInvoice(invoice);
    if (direct !== null) return direct;
    return fromRefs({ customer: invoice.customer });
  }

  async function subscriptionApp(subscription) {
    const direct = appIdOf(subscription.metadata);
    if (direct !== null) return direct;
    return fromRefs({ customer: subscription.customer });
  }

  function scoped(resolve) {
    return async (item) => {
      current = new Set();
      try {
        return await resolve(item);
      } finally {
        current = null;
      }
    };
  }

  function warnings() {
    return [...affected.entries()]
      .map(([label, count]) => {
        const [kind, failure] = label.split("|");
        return `${kind} lookup failed (${failure}), app attribution fell back for ${count} item${count === 1 ? "" : "s"}`;
      })
      .sort();
  }

  return {
    appOfTransaction: scoped(transactionApp),
    appOfInvoice: scoped(invoiceApp),
    appOfSubscription: scoped(subscriptionApp),
    warnings,
  };
}

export function publicTransaction(txn, app, project) {
  const currency = normalizeCurrency(txn.currency);
  return {
    id: txn.id ?? null,
    type: txn.type ?? null,
    reporting_category: txn.reporting_category ?? null,
    amount: toMajor(txn.amount ?? 0, currency),
    fee: toMajor(txn.fee ?? 0, currency),
    net: toMajor(txn.net ?? 0, currency),
    currency,
    created: isoOfSeconds(txn.created),
    available_on: isoOfSeconds(txn.available_on),
    status: txn.status ?? null,
    app,
    project,
  };
}

export function publicPayout(payout) {
  const currency = normalizeCurrency(payout.currency);
  return {
    id: payout.id ?? null,
    amount: toMajor(payout.amount ?? 0, currency),
    currency,
    arrival_date: isoOfSeconds(payout.arrival_date),
    status: payout.status ?? null,
  };
}
