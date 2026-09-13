'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { applyDiscount } = require('../src/discount');

// NOTE: these tests exercise the arithmetic only. They pass a bare object rather than a
// real cart, which is why the v2.4.0 formatting regression shipped undetected.
test('applies a percentage coupon', () => {
  const result = applyDiscount(
    { currencyCode: 'USD', lines: [{ unitAmountMinor: 1000, quantity: 2 }] },
    { percentOff: 10 },
  );
  assert.strictEqual(result.subtotalMinor, 2000);
  assert.strictEqual(result.discountMinor, 200);
  assert.strictEqual(result.totalMinor, 1800);
});

test('applies a fixed-amount coupon', () => {
  const result = applyDiscount(
    { currencyCode: 'USD', lines: [{ unitAmountMinor: 5000, quantity: 1 }] },
    { amountOffMinor: 1500 },
  );
  assert.strictEqual(result.totalMinor, 3500);
});

test('never discounts below zero', () => {
  const result = applyDiscount(
    { currencyCode: 'USD', lines: [{ unitAmountMinor: 100, quantity: 1 }] },
    { amountOffMinor: 99999 },
  );
  assert.strictEqual(result.totalMinor, 0);
});
