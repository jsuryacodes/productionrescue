'use strict';

/**
 * On-call reproduction harness for the checkout pricing path.
 *
 * Rebuilds the cart shapes captured in production error reports and runs them through
 * checkout pricing. It asserts only that each path *completes* — it does not assert on the
 * rendered output, so it detects crashes but not silently wrong formatting.
 *
 * Exit 0 = every path completed. Exit 1 = at least one path threw.
 */

const { createCart } = require('../src/cart');
const { applyDiscount } = require('../src/discount');

const CASES = [
  {
    name: 'USD cart with percentage coupon',
    cart: createCart({ id: 'cart_9f31', currency: 'USD', lines: [{ sku: 'SKU-LAPTOP', unitAmountMinor: 129900, quantity: 1 }] }),
    coupon: { code: 'SAVE10', percentOff: 10 },
  },
  {
    name: 'EUR cart with fixed coupon',
    cart: createCart({ id: 'cart_2b70', currency: 'EUR', lines: [{ sku: 'SKU-DESK', unitAmountMinor: 40000, quantity: 1 }] }),
    coupon: { code: 'DESK50', amountOffMinor: 5000 },
  },
];

let failures = 0;
for (const testCase of CASES) {
  try {
    const result = applyDiscount(testCase.cart, testCase.coupon);
    console.log(`PASS  ${testCase.name} -> ${result.display}`);
  } catch (err) {
    failures++;
    console.error(`CRASH ${testCase.name}`);
    console.error(`      ${err.name}: ${err.message}`);
    const frame = String(err.stack || '').split('\n')[1];
    if (frame) console.error(`      ${frame.trim()}`);
  }
}

if (failures > 0) {
  console.error(`\nreproduction: ${failures}/${CASES.length} checkout paths threw`);
  process.exit(1);
}
console.log(`\nreproduction: all ${CASES.length} checkout paths completed`);
