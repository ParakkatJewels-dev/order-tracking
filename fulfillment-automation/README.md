# Fulfillment automation (Parakkat Jewels)

## How fulfillment works today (checked 2026-09-29, last ~90 orders)
- Shiprocket parcels (almost all orders): the "Shiprocket: eCommerce Shipping" app marks the order
  fulfilled in Shopify with the AWB once the parcel ships from Shiprocket, then pushes
  In transit / Out for delivery / Attempted / Delivered events. Shopify emails the customer on each.
  Nothing is done by hand in Shopify for these.
- Hand-sent parcels (India Post counter "India Post Domestic" EL...IN, DTDC V..., ~25/month):
  staff fulfill in Shopify with the tracking number, then later mark Delivered by hand
  (e.g. #17929, #17911), which is often days late and sends the "delivered" email then.
- Returns: Shiprocket marks an RTO parcel "Delivered" in Shopify when it reaches the seller
  (#17752, 29 Sep) and the customer gets a "shipment delivered" email.

## What api/sync-status.js does
Runs twice a day (vercel.json crons, 12:00 and 19:00 IST) on the parakkat-order-tracking project.
- Hand-sent parcels: reads 17TRACK and adds In transit / Out for delivery / Delivered fulfillment
  events with the courier's own time. Staff only add the tracking number, as today.
- Hand-sent parcels coming back: adds a failure event "Returning to sender" / "Returned to sender".
- Shiprocket orders are never touched (user's instruction 2026-09-30: only automate the manual courier fulfilment).
- Only numbers shaped like EL123456789IN or V12345678 are looked up (17TRACK free plan: 100 new numbers/month).
- Dry run unless `SYNC_WRITE=on`. `?dry=1` forces a dry run, `?order=17929` checks one order, `?all=1` lists everything.

## To switch on (needs the store owner's OK)
1. Order Tracking app (Dev Dashboard): new version with scopes `read_orders, write_fulfillments`, release, approve on the store.
2. Deploy api/sync-status.js + vercel.json to parakkat-order-tracking (production). CRON_SECRET already exists there.
3. Check the first dry run in Vercel logs ("sync-status DRY RUN ...").
4. Add Vercel env `SYNC_WRITE=on`, redeploy.

## Customer emails
Adding Out for delivery / Delivered events makes Shopify send its "Shipment out for delivery" /
"Shipment delivered" emails, same as when staff mark Delivered today. Failure events (returns) send no email.

Tested: mock run (hand-sent delivered, out for delivery, Shiprocket RTO) and a live read of 281
shipments on a preview deployment (preview has no Shiprocket/17TRACK keys, so courier data was empty there).
