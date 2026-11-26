# Parakkat Jewels order tracking page

A "Track your order" page at parakkatjewels.com/pages/track-order that uses your
live theme's header, footer, fonts and buttons, so it looks like a built-in page.
Customers enter order number + email or phone and see status, courier tracking,
items, and a button to Shopify's own order status page.

## How it fits together
theme page (section) --fetch /apps/track--> Shopify app proxy --signed request--> backend/api/track.js --> Admin GraphQL API

The app proxy keeps the request on your own domain and Shopify signs it, so the
Admin token never reaches the browser.

## Status (2026-09-29)
Done by Claude:
- Theme copy "Kasinath v4 + Order Tracking (TEST)" (unpublished) has sections/order-tracking.liquid
  and templates/page.track-order.json. Live theme untouched.
- Page "Track Order" (/pages/track-order, template track-order) created, hidden.
- Lookup service deployed: Vercel project parakkat-order-tracking,
  https://parakkat-order-tracking-parakkat-jewels.vercel.app/api/track (SHOPIFY_SHOP set).

Left for the store owner:
1. Shopify admin > Settings > Apps > Develop apps > Build apps in Dev Dashboard. Create app "Order Tracking".
2. New version: Access scopes `read_orders`. App proxy: prefix `apps`, subpath `track`,
   URL `https://parakkat-order-tracking-parakkat-jewels.vercel.app/api/track`. Release it.
3. Install the app on the Parakkat Jewels store.
4. Copy the app's Client ID and Client secret into Vercel > parakkat-order-tracking > Settings >
   Environment Variables as SHOPIFY_CLIENT_ID and SHOPIFY_API_SECRET (mark as Sensitive), then redeploy.
5. Preview the TEST theme at /pages/track-order (page must be visible for preview), test with a real order.
6. Publish the TEST theme when happy (or copy the two files into the live theme).

## Notes
- Wrong order number and wrong email give the same message, so order numbers can't be guessed.
- Links like /pages/track-order?order=1024&contact=98xxxxxxxx auto-submit (useful for WhatsApp/SMS).
- Consider Vercel firewall rate limiting on /api/track.

## Update 2026-09-29 (v2)
- Amazon-style page: status headline with delivery date, 5-step progress bar, per-package cards with
  item photos, courier + AWB copy, dated scan timeline, order summary, help links. Mobile-first.
- Timeline uses Shiprocket milestones already synced to Shopify (shipped, out for delivery,
  attempted, delivered). Optional city-level scans: add SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD
  (a Shiprocket API user) to Vercel env and redeploy.
- TEST theme: truck icon in header (sections/header.liquid) + "Orders" footer column using new
  menu `orders-help` (not used by the live theme).
- Go live: make the Track Order page visible, then publish the TEST theme.

## v3 (2026-09-29)
- Timeline is oldest first and starts with "Order received". Each entry is colour-coded: brand gold for in transit, orange for out for delivery, green for delivered, and red for failed attempts and RTO.
- A courier partner strip ("India Post ... via Shiprocket") shows on each package.
- RTO replaces the Delivered step with a red "Returned to sender" or "Returning to sender" step. The hero section says "Return to origin (RTO)".
- Brand palette comes from the live theme settings: charcoal #1c1c1c, champagne gradient #fdfcfb to #e2d1c3, cream #fbf8f5, and a deeper gold #a5836a derived for contrast. Status colours are the theme's own: #307a07, #ed8a00 and #cb2b2b.
- Backend deployment dpl_BXBw9SQzoF16qaMisuw6nPYnbbkU. The response adds event `tone`, shipment `partner`/`rtoStartedAt`, and step `problem`.
- Previews: previews/v3-*.png (mock data shaped like #17752 and #18043).

## India Post fallback (2026-09-29, deploy dpl_3RLtnydUHsPwuqg2fwNqbVZma7u6)
- About 7% of recent orders (17 of the last 250) were booked by hand at the post office: courier
  "India Post Domestic", numbers like EL841596125IN, URL indiapost.gov.in. Shiprocket has no scans for these.
  (8 were DTDC by hand, V100… numbers; not covered.)
- Hand-booked parcels with no scans now show "Shipped" from the fulfillment date instead of "Preparing for dispatch".
- India Post tracking is used only when Shiprocket has nothing. It is off until these Vercel env vars exist:
  INDIAPOST_USERNAME, INDIAPOST_PASSWORD, INDIAPOST_BASE_URL (sandbox https://test.cept.gov.in/beextcustomer),
  optional INDIAPOST_TRACK_PATH (default /v1/tracking/{awb}, per the portal docs),
  optional OUTBOUND_PROXY_URL (http://user:pass@host:port) for a fixed outbound IP.
- Auth: POST {base}/v1/access/login {username,password} -> access_token (15 min) + refresh_token;
  refresh via /v1/access/TokenWithRtoken. Response parsing is tolerant of field names (event/date/time/office/remarks/rts).
- RTS flag = return to sender, shown like Shiprocket RTO.

## 17TRACK fallback (2026-09-29)
- Env var SEVENTEENTRACK_API_KEY (17TRACK API "security key"). Without it nothing changes.
- Order of sources per shipment: Shiprocket scans -> 17TRACK (only for non-Shiprocket tracking URLs,
  so Shiprocket parcels never use quota) -> India Post direct (if its env vars exist) -> Shopify events.
- First lookup of a number registers it (1 of 100 free/month); scans usually appear on a later lookup.
- Returns (sub_status Exception_Returning/Returned) show as Returning/Returned to sender. No provider name is shown.
