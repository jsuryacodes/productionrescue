'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createCart, cartTotalMinor, summarizeCart } = require('../src/cart');

const cart = createCart({
  id: 'cart_1',
  currency: 'USD',
  lines: [{ sku: 'A', unitAmountMinor: 2500, quantity: 2 }],
});

test('totals a cart', () => {
  assert.strictEqual(cartTotalMinor(cart), 5000);
});

test('summarises a cart with a formatted total', () => {
  const summary = summarizeCart(cart);
  assert.strictEqual(summary.itemCount, 2);
  assert.ok(summary.total.includes('50.00'));
});
