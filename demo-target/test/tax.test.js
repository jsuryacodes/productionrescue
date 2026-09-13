'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { taxRateFor, taxMinor } = require('../src/tax');

test('looks up known rates', () => {
  assert.strictEqual(taxRateFor('DE'), 0.19);
  assert.strictEqual(taxRateFor('US'), 0.0725);
});

test('unknown country is zero-rated', () => {
  assert.strictEqual(taxRateFor('ZZ'), 0);
});

test('computes tax on an amount', () => {
  assert.strictEqual(taxMinor(10000, 'DE'), 1900);
});
