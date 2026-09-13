'use strict';

const { formatMoney } = require('./money');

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
    display: formatMoney(totalMinor, cart.currencyCode),
  };
}

module.exports = { applyDiscount };
