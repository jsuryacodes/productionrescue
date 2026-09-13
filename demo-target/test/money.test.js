'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { formatMoney, isSupportedCurrency } = require('../src/money');

test('formats USD amounts', () => {
  assert.match(formatMoney(12345, 'USD'), /12,?345|123\.45/);
  assert.ok(formatMoney(123, 'USD').includes('1.23'));
});

test('formats EUR amounts in the euro locale', () => {
  const out = formatMoney(10000, 'EUR');
  assert.ok(out.includes('€'), `expected a euro symbol, got ${out}`);
});

test('reports supported currencies', () => {
  assert.strictEqual(isSupportedCurrency('USD'), true);
  assert.strictEqual(isSupportedCurrency('XYZ'), false);
});
