# Parakkat Jewels order tracking

- `order-tracking/` - the customer order tracking page: Vercel backend (`backend/api/track.js`) and Shopify theme files (`theme/`).
- `fulfillment-automation/` - the scheduled job that updates delivery status for hand-sent India Post / DTDC parcels (`api/sync-status.js`, `vercel.json`).

All keys and passwords are read from Vercel environment variables. None are stored in this repository.
