/**
 * Commit history for the `checkout-api` fixture repository.
 *
 * Each generation is materialised as a real git commit (see `materializeFixtureRepo`), so
 * `git log`, `git show`, `git log -S` and `git diff` all return genuine results. The final
 * generation is the working tree in `demo-target/`.
 *
 * The history encodes the diagnostic difficulty of the incident on purpose:
 *
 *   1. `feat(checkout): coupons`      introduces `cart.currencyCode` — a field the cart has
 *                                     never had. Harmless at the time, because the legacy
 *                                     formatter silently defaulted to USD.
 *   2. `chore(release): 2.3.9`        version bump only.
 *   3. `perf(tax): memoise ...`       plausible-looking but unrelated change in the same release.
 *   4. `chore(ops): reproduction ...` on-call harness that passes at this point in history.
 *   5. `refactor(money): centralise`  removes the silent default, turning the latent typo fatal.
 *
 * A naive reading blames (5). The evidence only supports the correct conclusion once an agent
 * notices that the faulty *call site* came from (1).
 */

export interface RepoGeneration {
  message: string;
  author: string;
  email: string;
  /** Git-parseable date. Fixed values keep the demo reproducible. */
  date: string;
  write?: Record<string, string>;
  remove?: string[];
  /** Copy the current `demo-target/` working tree in as this generation. */
  fromDemoTarget?: boolean;
  tag?: string;
}

const LEGACY_MONEY = `'use strict';

const SYMBOLS = { USD: '$', EUR: '\\u20ac', GBP: '\\u00a3', INR: '\\u20b9' };

/**
 * Legacy amount formatter.
 * Falls back to USD when the caller does not supply a currency.
 */
function formatAmount(amountMinor, currency) {
  const symbol = SYMBOLS[currency] || SYMBOLS.USD;
  return symbol + (amountMinor / 100).toFixed(2);
}

module.exports = { formatAmount, SYMBOLS };
`;

const LEGACY_DISCOUNT = `'use strict';

const { formatAmount } = require('./money');

/**
 * Apply a coupon to a cart and return the priced result.
 * Only carts that actually carry a coupon reach the formatting path.
 */
function applyDiscount(cart, coupon) {
  const subtotalMinor = cart.lines.reduce((sum, line) => sum + line.unitAmountMinor * line.quantity, 0);

  let discountMinor = 0;
  if (coupon && coupon.percentOff) {
    discountMinor = Math.round(subtotalMinor * (coupon.percentOff / 100));
  } else if (coupon && coupon.amountOffMinor) {
    discountMinor = Math.min(coupon.amountOffMinor, subtotalMinor);
  }

  const totalMinor = Math.max(subtotalMinor - discountMinor, 0);

  return {
    subtotalMinor,
    discountMinor,
    totalMinor,
    display: formatAmount(totalMinor, cart.currencyCode),
  };
}

module.exports = { applyDiscount };
`;

const LEGACY_CART = `'use strict';

const { formatAmount } = require('./money');

/** A cart carries its currency on \`currency\` (ISO-4217). */
function createCart({ id, currency, lines }) {
  return { id, currency, lines: lines || [] };
}

function cartTotalMinor(cart) {
  return cart.lines.reduce((sum, line) => sum + line.unitAmountMinor * line.quantity, 0);
}

function summarizeCart(cart) {
  return {
    id: cart.id,
    itemCount: cart.lines.reduce((n, l) => n + l.quantity, 0),
    total: formatAmount(cartTotalMinor(cart), cart.currency),
  };
}

module.exports = { createCart, cartTotalMinor, summarizeCart };
`;

const LEGACY_INVOICE = `'use strict';

const { formatAmount } = require('./money');

function renderInvoice(invoice) {
  return {
    number: invoice.number,
    lines: invoice.lines.map((line) => ({
      label: line.label,
      amount: formatAmount(line.amountMinor, invoice.currency),
    })),
    total: formatAmount(invoice.lines.reduce((s, l) => s + l.amountMinor, 0), invoice.currency),
  };
}

module.exports = { renderInvoice };
`;

const LEGACY_RECEIPT = `'use strict';

const { formatAmount } = require('./money');

function renderReceipt(order) {
  return 'Order ' + order.id + ': ' + formatAmount(order.totalMinor, order.currency);
}

module.exports = { renderReceipt };
`;

const LEGACY_TAX = `'use strict';

const RATES = { US: 0.0725, DE: 0.19, GB: 0.2, IN: 0.18 };

function taxRateFor(countryCode) {
  return RATES[countryCode] != null ? RATES[countryCode] : 0;
}

function taxMinor(amountMinor, countryCode) {
  return Math.round(amountMinor * taxRateFor(countryCode));
}

module.exports = { taxRateFor, taxMinor };
`;

const MEMOISED_TAX = `'use strict';

const RATES = { US: 0.0725, DE: 0.19, GB: 0.2, IN: 0.18 };
const cache = new Map();

/** v2.4.0: memoised because the rate table lookup showed up in checkout p99. */
function taxRateFor(countryCode) {
  if (cache.has(countryCode)) return cache.get(countryCode);
  const rate = RATES[countryCode] != null ? RATES[countryCode] : 0;
  cache.set(countryCode, rate);
  return rate;
}

function taxMinor(amountMinor, countryCode) {
  return Math.round(amountMinor * taxRateFor(countryCode));
}

module.exports = { taxRateFor, taxMinor, __cache: cache };
`;

const LEGACY_INDEX = `'use strict';

module.exports = {
  ...require('./money'),
  ...require('./cart'),
  ...require('./discount'),
  ...require('./invoice'),
  ...require('./receipt'),
  ...require('./tax'),
};
`;

const LEGACY_MONEY_TEST = `'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { formatAmount } = require('../src/money');

test('formats USD amounts', () => {
  assert.strictEqual(formatAmount(12345, 'USD'), '$123.45');
});

test('falls back to USD when no currency is given', () => {
  assert.strictEqual(formatAmount(100, undefined), '$1.00');
});
`;

const LEGACY_CART_TEST = `'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createCart, cartTotalMinor } = require('../src/cart');

test('totals a cart', () => {
  const cart = createCart({ id: 'c1', currency: 'USD', lines: [{ unitAmountMinor: 2500, quantity: 2 }] });
  assert.strictEqual(cartTotalMinor(cart), 5000);
});
`;

const LEGACY_TAX_TEST = `'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { taxRateFor } = require('../src/tax');

test('looks up known rates', () => {
  assert.strictEqual(taxRateFor('DE'), 0.19);
});
`;

const LEGACY_DISCOUNT_TEST = `'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { applyDiscount } = require('../src/discount');

// NOTE: these tests exercise the arithmetic only. They pass a bare object rather than a
// real cart, which is why the currency field name is never checked here.
test('applies a percentage coupon', () => {
  const result = applyDiscount({ currencyCode: 'USD', lines: [{ unitAmountMinor: 1000, quantity: 2 }] }, { percentOff: 10 });
  assert.strictEqual(result.totalMinor, 1800);
});
`;

const pkg = (version: string) => `{
  "name": "checkout-api",
  "version": "${version}",
  "private": true,
  "description": "Checkout pricing service (demo target for Production Rescue).",
  "main": "src/index.js",
  "scripts": {
    "test": "node --test test/*.test.js",
    "repro": "node repro/crash.js"
  }
}
`;

const REPRO_HARNESS = `'use strict';

/**
 * On-call reproduction harness for the checkout pricing path.
 * Asserts only that each path completes, so it detects crashes but not wrong formatting.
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
    console.log('PASS  ' + testCase.name + ' -> ' + result.display);
  } catch (err) {
    failures++;
    console.error('CRASH ' + testCase.name);
    console.error('      ' + err.name + ': ' + err.message);
  }
}

if (failures > 0) {
  console.error('\\nreproduction: ' + failures + '/' + CASES.length + ' checkout paths threw');
  process.exit(1);
}
console.log('\\nreproduction: all ' + CASES.length + ' checkout paths completed');
`;

export const REPO_HISTORY: RepoGeneration[] = [
  {
    message:
      'feat(checkout): percentage and fixed-amount coupons\n\nAdds applyDiscount() behind the coupon flag. Pricing arithmetic is unit tested;\nrendering reuses the shared legacy formatter.',
    author: 'Priya Raman',
    email: 'priya@checkout-api.internal',
    date: '2026-07-29T11:04:00+05:30',
    write: {
      'package.json': pkg('2.3.8'),
      'README.md': '# checkout-api\n\nCheckout pricing service. Handles cart totals, coupons, tax and money formatting.\n',
      'src/money.js': LEGACY_MONEY,
      'src/cart.js': LEGACY_CART,
      'src/discount.js': LEGACY_DISCOUNT,
      'src/invoice.js': LEGACY_INVOICE,
      'src/receipt.js': LEGACY_RECEIPT,
      'src/tax.js': LEGACY_TAX,
      'src/index.js': LEGACY_INDEX,
      'test/money.test.js': LEGACY_MONEY_TEST,
      'test/cart.test.js': LEGACY_CART_TEST,
      'test/tax.test.js': LEGACY_TAX_TEST,
      'test/discount.test.js': LEGACY_DISCOUNT_TEST,
    },
  },
  {
    message: 'chore(release): 2.3.9',
    author: 'checkout-api CI',
    email: 'ci@checkout-api.internal',
    date: '2026-08-14T09:20:00+05:30',
    write: { 'package.json': pkg('2.3.9') },
    tag: 'v2.3.9',
  },
  {
    message:
      'perf(tax): memoise rate lookups to cut checkout p99\n\nThe rate table lookup showed up in checkout p99 profiles. Cache per country code.',
    author: 'Daniel Okoro',
    email: 'daniel@checkout-api.internal',
    date: '2026-09-09T16:41:00+05:30',
    write: { 'src/tax.js': MEMOISED_TAX },
  },
  {
    message:
      'chore(ops): add checkout reproduction harness for on-call\n\nReplays the cart shapes we see in production error reports. Not wired into CI yet.',
    author: 'Sam Levin',
    email: 'sam@checkout-api.internal',
    date: '2026-09-10T18:02:00+05:30',
    write: { 'repro/crash.js': REPRO_HARNESS },
  },
  {
    message:
      'refactor(money): centralise currency formatting behind Intl\n\nReplaces the hand-rolled symbol table with Intl.NumberFormat and makes `currency`\na required argument — formatting an amount without knowing its currency is a bug,\nso the formatter no longer guesses one. Updates all call sites.',
    author: 'Daniel Okoro',
    email: 'daniel@checkout-api.internal',
    date: '2026-09-11T14:07:00+05:30',
    fromDemoTarget: true,
    tag: 'v2.4.0',
  },
];

/** Commit subjects, in order, used by the Sentry release fixture to reference real commits. */
export const RELEASE_MAP: Record<string, string[]> = {
  '2.3.9': ['chore(release): 2.3.9', 'feat(checkout): percentage and fixed-amount coupons'],
  '2.4.0': [
    'refactor(money): centralise currency formatting behind Intl',
    'chore(ops): add checkout reproduction harness for on-call',
    'perf(tax): memoise rate lookups to cut checkout p99',
  ],
};
