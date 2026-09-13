'use strict';

/**
 * Centralised money formatting.
 *
 * v2.4.0 removed the per-module formatting helpers in favour of this one. `currency` is a
 * required argument: formatting an amount without knowing its currency is always a bug,
 * so this module deliberately does not guess one.
 */

const FORMATTERS = {
  USD: new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }),
  EUR: new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }),
  GBP: new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }),
  INR: new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }),
};

function formatMoney(amountMinor, currency) {
  const formatter = FORMATTERS[currency];
  return formatter.format(amountMinor / 100);
}

function isSupportedCurrency(currency) {
  return Object.prototype.hasOwnProperty.call(FORMATTERS, currency);
}

module.exports = { formatMoney, isSupportedCurrency, SUPPORTED_CURRENCIES: Object.keys(FORMATTERS) };
