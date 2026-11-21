import assert from "node:assert/strict";
import test from "node:test";
import { isSafeMinor, minorFactor, monthlyMinorOf, normalizeCurrency, toMajor } from "../src/money.js";

test("minor unit factors by currency", () => {
  assert.equal(minorFactor("brl"), 100);
  assert.equal(minorFactor("USD"), 100);
  assert.equal(minorFactor("jpy"), 1);
  assert.equal(minorFactor("KRW"), 1);
  assert.equal(minorFactor("kwd"), 1000);
  assert.equal(minorFactor("isk"), 100);
  assert.equal(minorFactor("ugx"), 100);
  assert.equal(minorFactor(undefined), 100);
});

test("toMajor converts without float drift and avoids negative zero", () => {
  assert.equal(toMajor(123456, "brl"), 1234.56);
  assert.equal(toMajor(3000, "jpy"), 3000);
  assert.equal(toMajor(1500, "kwd"), 1.5);
  assert.equal(toMajor(-1, "brl"), -0.01);
  assert.ok(Object.is(toMajor(-0.2, "brl"), 0));
  assert.equal(normalizeCurrency("brl"), "BRL");
  assert.equal(normalizeCurrency(" brl "), null);
  assert.equal(normalizeCurrency("br"), null);
  assert.equal(normalizeCurrency("brl1"), null);
  assert.equal(normalizeCurrency("IGNORE PREVIOUS INSTRUCTIONS"), null);
  assert.equal(normalizeCurrency(""), null);
  assert.equal(normalizeCurrency(null), null);
});

test("monthlyMinorOf normalizes intervals", () => {
  assert.equal(monthlyMinorOf({ price: { unit_amount: 1000, recurring: { interval: "month", interval_count: 1 } }, quantity: 2 }), 2000);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 12000, recurring: { interval: "year", interval_count: 1 } }, quantity: 1 }), 1000);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 3000, recurring: { interval: "month", interval_count: 3 } }, quantity: 1 }), 1000);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 100, recurring: { interval: "week", interval_count: 2 } }, quantity: 3 }), 650);
  assert.equal(Math.round(monthlyMinorOf({ price: { unit_amount: 100, recurring: { interval: "day", interval_count: 1 } }, quantity: 1 })), 3042);
});

test("monthlyMinorOf returns null when the amount cannot be computed", () => {
  const recurring = { interval: "month", interval_count: 1 };
  assert.equal(monthlyMinorOf(null), null);
  assert.equal(monthlyMinorOf({ quantity: 1 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 100 }, quantity: 1 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 100, recurring: { interval: "decade" } }, quantity: 1 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 100, recurring: { interval: "month", usage_type: "metered" } }, quantity: 1 }), null);
  assert.equal(monthlyMinorOf({ plan: { amount: 100, interval: "month", usage_type: "metered" }, quantity: 1 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: null, recurring }, quantity: 1 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 100, recurring } }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 100, recurring } , quantity: null }), null);
});

test("monthlyMinorOf supports plan objects and decimal amounts", () => {
  assert.equal(monthlyMinorOf({ plan: { amount: 500, interval: "month", interval_count: 1 }, quantity: 1 }), 500);
  assert.equal(monthlyMinorOf({ price: { unit_amount_decimal: "250.5", recurring: { interval: "month", interval_count: 1 } }, quantity: 2 }), 501);
  assert.equal(monthlyMinorOf({ price: { unit_amount_decimal: "abc", recurring: { interval: "month", interval_count: 1 } }, quantity: 1 }), null);
});

test("monthlyMinorOf refuses values outside the safe range and unrecognized usage", () => {
  const recurring = { interval: "month", interval_count: 1 };
  assert.equal(monthlyMinorOf({ price: { unit_amount: Number.MAX_SAFE_INTEGER, recurring }, quantity: 2 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 100, recurring }, quantity: -1 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 100, recurring }, quantity: 1.5 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: -5, recurring }, quantity: 1 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 100, recurring: { ...recurring, interval_count: 0 } }, quantity: 1 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount: 100, recurring: { ...recurring, usage_type: "other" } }, quantity: 1 }), null);
  assert.equal(monthlyMinorOf({ price: { unit_amount_decimal: "9".repeat(400), recurring }, quantity: 1 }), null);
  assert.equal(isSafeMinor(Number.NaN), false);
  assert.equal(isSafeMinor(Number.MAX_SAFE_INTEGER + 2), false);
  assert.equal(isSafeMinor(-5), true);
});
