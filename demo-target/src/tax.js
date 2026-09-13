'use strict';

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
