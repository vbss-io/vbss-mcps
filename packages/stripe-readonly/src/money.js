export const MAX_MINOR = Number.MAX_SAFE_INTEGER;

const ZERO_DECIMAL = new Set([
  "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "VND", "VUV", "XAF", "XOF", "XPF",
]);
const THREE_DECIMAL = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);
const INTERVAL_TO_MONTH = { day: 365 / 12, week: 52 / 12, month: 1, year: 1 / 12 };
const CURRENCY_SHAPE = /^[A-Za-z]{3}$/;
export const ISO_4217 = new Set(
  (
    "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC " +
    "CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HTG HUF IDR ILS INR IQD IRR ISK JMD " +
    "JOD JPY KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD " +
    "NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SVC " +
    "SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWG ZWL"
  ).split(" ")
);

export function normalizeCurrency(value) {
  if (typeof value !== "string" || !CURRENCY_SHAPE.test(value)) return null;
  const code = value.toUpperCase();
  return ISO_4217.has(code) ? code : null;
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

export function isSafeMinor(value) {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_MINOR;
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
  const recurring = price.recurring ?? (price.interval ? { interval: price.interval, interval_count: price.interval_count, usage_type: price.usage_type } : null);
  if (recurring === null) return null;
  const perMonth = INTERVAL_TO_MONTH[recurring.interval];
  if (perMonth === undefined) return null;
  const usage = recurring.usage_type ?? price.usage_type;
  if (usage !== undefined && usage !== "licensed") return null;
  const unit = unitAmountOf(price);
  if (unit === null || !Number.isFinite(unit) || unit < 0) return null;
  if (!Number.isInteger(item.quantity) || item.quantity < 0) return null;
  if (!Number.isInteger(recurring.interval_count) || recurring.interval_count < 1) return null;
  const monthly = (unit * item.quantity * perMonth) / recurring.interval_count;
  return isSafeMinor(monthly) ? monthly : null;
}
