'use strict';

const { formatMoney } = require('./money');

function renderInvoice(invoice) {
  return {
    number: invoice.number,
    lines: invoice.lines.map((line) => ({
      label: line.label,
      amount: formatMoney(line.amountMinor, invoice.currency),
    })),
    total: formatMoney(invoice.lines.reduce((s, l) => s + l.amountMinor, 0), invoice.currency),
  };
}

module.exports = { renderInvoice };
