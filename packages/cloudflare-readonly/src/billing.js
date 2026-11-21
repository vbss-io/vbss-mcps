import { floorDays, plausibleDays, sumNullable } from "./util.js";
import { enumValue, parseInstant, planClass, priceOf, SUBSCRIPTION_STATES } from "./validate.js";

const MONTHS_PER_FREQUENCY = { monthly: 1, quarterly: 3, yearly: 12, annually: 12, annual: 12 };
const INACTIVE_STATES = new Set(["cancelled", "canceled", "expired", "failed"]);

export async function fetchZoneSubscription(client, zoneTag) {
  return (await client.get(`/zones/${encodeURIComponent(zoneTag)}/subscription`)) ?? null;
}

export async function fetchAccountSubscriptions(client, accountId) {
  const result = await client.get(`/accounts/${encodeURIComponent(accountId)}/subscriptions`);
  return Array.isArray(result) ? result : [];
}

export function describeSubscription(subscription, nowMs) {
  if (subscription === null || typeof subscription !== "object") {
    return { planName: null, monthlyUsd: null, daysToRenewal: null, state: null, issue: "no subscription returned" };
  }
  const price = priceOf(subscription.price);
  const currency = typeof subscription.currency === "string" ? subscription.currency.toUpperCase() : null;
  const months = MONTHS_PER_FREQUENCY[String(subscription.frequency ?? "").toLowerCase()] ?? null;
  let monthlyUsd = null;
  let issue = null;
  if (subscription.price !== undefined && subscription.price !== null && price === null) {
    issue = "price out of range";
  } else if (price === 0) {
    monthlyUsd = 0;
  } else if (price !== null && currency !== "USD") {
    issue = "price not in USD";
  } else if (price !== null && months === null) {
    issue = "unrecognized billing frequency";
  } else if (price !== null) {
    monthlyUsd = price / months;
  }
  const renewal = parseInstant(subscription.current_period_end);
  const planName = subscription.rate_plan?.public_name ?? subscription.rate_plan?.id ?? null;
  return {
    planName: planName === null ? null : planClass(planName),
    monthlyUsd,
    daysToRenewal: renewal === null ? null : plausibleDays(floorDays(nowMs, renewal)),
    state: typeof subscription.state === "string" ? enumValue(subscription.state, SUBSCRIPTION_STATES) : null,
    issue,
  };
}

export function summarizeAccountSubscriptions(subscriptions, nowMs) {
  const active = subscriptions
    .map((subscription) => describeSubscription(subscription, nowMs))
    .filter((item) => item.state === null || !INACTIVE_STATES.has(item.state));
  const renewals = active.map((item) => item.daysToRenewal).filter((days) => days !== null);
  return {
    count: active.length,
    monthlyUsd: active.length === 0 ? null : sumNullable(active.map((item) => item.monthlyUsd)),
    daysToRenewal: renewals.length === 0 ? null : Math.min(...renewals),
    issues: [...new Set(active.map((item) => item.issue).filter(Boolean))],
  };
}
