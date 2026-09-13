# checkout-api

Checkout pricing service. Handles cart totals, coupons, tax and money formatting.

- `npm test` — unit tests (`node --test`)
- `npm run repro` — replay the checkout paths captured from production error reports

Money formatting is centralised in `src/money.js`. Every caller must pass an explicit
ISO-4217 currency; the formatter deliberately does not guess one.
