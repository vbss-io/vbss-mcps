import { z } from "zod";
import { shapeError } from "./client.js";
import { ISO_4217, MAX_MINOR } from "./money.js";
import { MAX_EPOCH_SECONDS, MIN_EPOCH_SECONDS } from "./util.js";

export const ID_PATTERN = /^[a-z]{2,6}_[A-Za-z0-9]{8,64}$/;
export const APP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const OTHER = "other";

const TRANSACTION_TYPES = [
  "adjustment", "advance", "advance_funding", "anticipation_repayment", "application_fee", "application_fee_refund", "charge",
  "climate_order_purchase", "climate_order_refund", "connect_collection_transfer", "contribution", "issuing_authorization_hold",
  "issuing_authorization_release", "issuing_dispute", "issuing_transaction", "obligation_outbound", "obligation_reversal_inbound",
  "payment", "payment_failure_refund", "payment_network_reserve_hold", "payment_network_reserve_release", "payment_refund",
  "payment_reversal", "payment_unavailable_reserve_hold", "payment_unavailable_reserve_release", "payout", "payout_cancel",
  "payout_failure", "payout_minimum_balance_hold", "payout_minimum_balance_release", "refund", "refund_failure", "reserve_transaction",
  "reserved_funds", "stripe_fee", "stripe_fx_fee", "stripe_balance_payment_debit", "stripe_balance_payment_debit_reversal", "tax_fee",
  "topup", "topup_reversal", "transfer", "transfer_cancel", "transfer_failure", "transfer_refund",
];
const REPORTING_CATEGORIES = [
  "advance", "advance_funding", "anticipation_repayment", "charge", "charge_failure", "connect_collection_transfer",
  "connect_reserved_funds", "contribution", "dispute", "dispute_reversal", "fee", "issuing_authorization_hold",
  "issuing_authorization_release", "issuing_dispute", "issuing_transaction", "network_cost", "other_adjustment",
  "partial_capture_reversal", "payout", "payout_reversal", "platform_earning", "platform_earning_refund", "refund", "refund_failure",
  "risk_reserved_funds", "tax", "topup", "topup_reversal", "transfer", "transfer_reversal", "unreconciled_customer_funds",
];
const TRANSACTION_STATUSES = ["available", "pending"];
const PAYOUT_STATUSES = ["paid", "pending", "in_transit", "canceled", "failed"];
const SUBSCRIPTION_STATUSES = ["incomplete", "incomplete_expired", "trialing", "active", "past_due", "canceled", "unpaid", "paused"];
const INVOICE_STATUSES = ["draft", "open", "paid", "uncollectible", "void"];
const INTERVALS = ["day", "week", "month", "year"];
const USAGE_TYPES = ["licensed", "metered"];
const MAX_INTERVAL_COUNT = 1200;
const SOURCE_OBJECTS = ["charge", "refund", "dispute"];

export function enumOrOther(allowed) {
  return z.string().transform((value) => (allowed.includes(value) ? value : OTHER));
}

const Id = z.string().regex(ID_PATTERN);
const Currency = z
  .string()
  .regex(/^[A-Za-z]{3}$/)
  .refine((value) => ISO_4217.has(value.toUpperCase()))
  .transform((value) => value.toUpperCase());
const Signed = z.number().int().min(-MAX_MINOR).max(MAX_MINOR);
const Unsigned = z.number().int().min(0).max(MAX_MINOR);
const Epoch = z.number().int().min(MIN_EPOCH_SECONDS).max(MAX_EPOCH_SECONDS);
export const INVALID_ID = "(invalid id)";
export const KIND_PREFIXES = {
  charge: ["ch", "py"],
  refund: ["re", "pyr"],
  dispute: ["dp", "du"],
  paymentIntent: ["pi"],
  invoice: ["in"],
  customer: ["cus"],
};

function prefixPattern(prefixes) {
  return new RegExp(`^(?:${prefixes.join("|")})_[A-Za-z0-9]{8,64}$`);
}

const KIND_PATTERNS = Object.fromEntries(Object.entries(KIND_PREFIXES).map(([kind, prefixes]) => [kind, prefixPattern(prefixes)]));

export function isIdOfKind(kind, value) {
  return typeof value === "string" && KIND_PATTERNS[kind].test(value);
}

function Ref(kind) {
  return z.unknown().optional().transform((value) => {
    if (value === null || value === undefined) return null;
    const id = typeof value === "string" ? value : typeof value === "object" && typeof value.id === "string" ? value.id : null;
    return isIdOfKind(kind, id) ? id : INVALID_ID;
  });
}

function ExposedId(prefix) {
  const pattern = prefixPattern([prefix]);
  return z.string().transform((value) => (pattern.test(value) ? value : INVALID_ID));
}

function lenientEnum(allowed) {
  return z.string().nullable().transform((value) => (value !== null && allowed.includes(value) ? value : OTHER));
}
const Metadata = z.record(z.string(), z.unknown()).nullable().optional();
const SubscriptionDetails = z.object({ metadata: Metadata }).nullable().optional();

export function shapeOf(schema, value, resource) {
  const result = schema.safeParse(value);
  if (!result.success) throw shapeError(resource);
  return result.data;
}

export function isValid(schema, value) {
  return schema.safeParse(value).success;
}

export const ListPage = z.object({ data: z.array(z.unknown()), has_more: z.boolean() });
export const ProbeList = z.object({ data: z.array(z.unknown()) });
export const ProbeTransactions = z.object({ data: z.array(z.object({ created: Epoch })) });

const BalanceEntry = z.object({ amount: Signed, currency: Currency });
export const Balance = z.object({ livemode: z.boolean(), available: z.array(BalanceEntry), pending: z.array(BalanceEntry) });
export const Account = z.object({
  country: z.string().regex(/^[A-Z]{2}$/).nullable().optional(),
  default_currency: Currency.nullable().optional(),
});

export const BalanceTransaction = z.object({
  id: ExposedId("txn"),
  amount: Signed,
  fee: Signed,
  net: Signed,
  currency: Currency,
  created: Epoch,
  available_on: Epoch,
  type: enumOrOther(TRANSACTION_TYPES),
  reporting_category: enumOrOther(REPORTING_CATEGORIES),
  status: enumOrOther(TRANSACTION_STATUSES),
  source: z.unknown().optional(),
});

export const Payout = z.object({
  id: ExposedId("po"),
  amount: Signed,
  currency: Currency,
  arrival_date: Epoch,
  status: enumOrOther(PAYOUT_STATUSES),
});

const Recurring = z.object({
  interval: enumOrOther(INTERVALS),
  interval_count: z.number().int().min(1).max(MAX_INTERVAL_COUNT),
  usage_type: enumOrOther(USAGE_TYPES).optional(),
});
const Price = z.object({
  currency: Currency.optional(),
  unit_amount: Unsigned.nullable().optional(),
  unit_amount_decimal: z.string().regex(/^\d{1,30}(\.\d{1,12})?$/).nullable().optional(),
  recurring: Recurring.nullable().optional(),
});
const Plan = z.object({
  currency: Currency.optional(),
  amount: Unsigned.nullable().optional(),
  interval: enumOrOther(INTERVALS),
  interval_count: z.number().int().min(1).max(MAX_INTERVAL_COUNT),
  usage_type: enumOrOther(USAGE_TYPES).optional(),
});
const SubscriptionItem = z
  .object({
    price: Price.nullable().optional(),
    plan: z.unknown().optional(),
    quantity: Unsigned.nullable().optional(),
  })
  .transform((item, context) => {
    if (item.price !== null && item.price !== undefined) return { price: item.price, quantity: item.quantity };
    if (item.plan === null || item.plan === undefined) return { quantity: item.quantity };
    const plan = Plan.safeParse(item.plan);
    if (!plan.success) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "invalid plan" });
      return z.NEVER;
    }
    return { plan: plan.data, quantity: item.quantity };
  });

export const Subscription = z.object({
  id: Id,
  status: enumOrOther(SUBSCRIPTION_STATUSES),
  created: Epoch,
  ended_at: Epoch.nullable().optional(),
  canceled_at: Epoch.nullable().optional(),
  currency: Currency.nullable().optional(),
  customer: Ref("customer"),
  metadata: Metadata,
  items: z.object({ data: z.array(SubscriptionItem), has_more: z.boolean().optional() }),
});

export const Invoice = z.object({
  id: Id,
  status: lenientEnum(INVOICE_STATUSES),
  attempt_count: z.number().int().min(0).max(1000000),
  created: Epoch,
  currency: Currency,
  customer: Ref("customer"),
  metadata: Metadata,
  subscription_details: SubscriptionDetails,
  parent: z.object({ subscription_details: SubscriptionDetails }).nullable().optional(),
});

const ChargeLookup = z.object({
  metadata: Metadata,
  payment_intent: Ref("paymentIntent"),
  invoice: Ref("invoice"),
  customer: Ref("customer"),
});
const IntentLookup = z.object({ metadata: Metadata, invoice: Ref("invoice"), customer: Ref("customer") });
const InvoiceLookup = z.object({
  metadata: Metadata,
  customer: Ref("customer"),
  subscription_details: SubscriptionDetails,
  parent: z.object({ subscription_details: SubscriptionDetails }).nullable().optional(),
});
const CustomerLookup = z.object({ metadata: Metadata });
const ChargeRelatedLookup = z.object({ charge: Ref("charge"), payment_intent: Ref("paymentIntent"), customer: Ref("customer") });

export const LOOKUP_SCHEMAS = {
  charge: ChargeLookup,
  refund: ChargeRelatedLookup,
  dispute: ChargeRelatedLookup,
  paymentIntent: IntentLookup,
  invoice: InvoiceLookup,
  customer: CustomerLookup,
};

export function sourceKindOf(source) {
  if (source === null || source === undefined) return null;
  if (typeof source === "object") {
    return typeof source.object === "string" && SOURCE_OBJECTS.includes(source.object) ? source.object : null;
  }
  if (typeof source !== "string") return null;
  const prefix = source.split("_")[0];
  if (prefix === "ch" || prefix === "py") return "charge";
  if (prefix === "re" || prefix === "pyr") return "refund";
  if (prefix === "dp" || prefix === "du") return "dispute";
  return null;
}

export function refIdOf(ref) {
  if (typeof ref === "string") return ref;
  return ref !== null && typeof ref === "object" && typeof ref.id === "string" ? ref.id : null;
}

export function appIdOf(metadata) {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  if (!Object.hasOwn(metadata, "appId")) return null;
  const raw = metadata.appId;
  const value = typeof raw === "string" ? raw.trim() : null;
  return value !== null && APP_ID_PATTERN.test(value) ? value : null;
}
