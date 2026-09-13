'use strict';

const { formatMoney } = require('./money');

/** A cart carries its currency on `currency` (ISO-4217). */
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
    total: formatMoney(cartTotalMinor(cart), cart.currency),
  };
}

module.exports = { createCart, cartTotalMinor, summarizeCart };
