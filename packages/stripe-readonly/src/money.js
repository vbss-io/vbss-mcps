const ZERO_DECIMAL = new Set([
  "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "VND", "VUV", "XAF", "XOF", "XPF",
]);
const THREE_DECIMAL = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);
const INTERVAL_TO_MONTH = { day: 365 / 12, week: 52 / 12, month: 1, year: 1 / 12 };

export function normalizeCurrency(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim().toUpperCase() : null;
}

export function minorFactor(currency) {
  const code = normalizeCurrency(currency);
  if (ZERO_DECIMAL.has(code)) return 1;
  if (THREE_DECIMAL.has(code)) return 1000;
  return 100;
}

export function toMajor(minor, currency) {
  const value = Math.round(minor) / minorFactor(currency);
  return value === 0 ? 0 : value;
}

function unitAmountOf(price) {
  if (typeof price.unit_amount === "number") return price.unit_amount;
  if (typeof price.amount === "number") return price.amount;
  if (typeof price.unit_amount_decimal === "string") return Number(price.unit_amount_decimal);
  return null;
}

export function monthlyMinorOf(item) {
  const price = item?.price ?? item?.plan ?? null;
  if (price === null) return null;
  const recurring = price.recurring ?? (price.interval ? { interval: price.interval, interval_count: price.interval_count } : null);
  if (recurring === null) return null;
  const perMonth = INTERVAL_TO_MONTH[recurring.interval];
  if (perMonth === undefined) return null;
  if (recurring.usage_type === "metered" || price.usage_type === "metered") return null;
  const unit = unitAmountOf(price);
  if (unit === null || !Number.isFinite(unit)) return null;
  if (typeof item.quantity !== "number" || !Number.isFinite(item.quantity)) return null;
  const count = recurring.interval_count > 0 ? recurring.interval_count : 1;
  return (unit * item.quantity * perMonth) / count;
}
