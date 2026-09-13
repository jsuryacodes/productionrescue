'use strict';

const { formatMoney } = require('./money');

function renderReceipt(order) {
  return `Order ${order.id}: ${formatMoney(order.totalMinor, order.currency)}`;
}

module.exports = { renderReceipt };
