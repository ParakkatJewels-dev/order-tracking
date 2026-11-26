// Scheduled job: keeps Shopify shipment status in step with the courier, so nobody marks
// Delivered by hand. Runs from Vercel Cron (see vercel.json) or by hand with ?dry=1.
//
// 1. Hand-sent parcels (India Post counter bookings, DTDC; staff add the tracking number in
//    Shopify as today): reads 17TRACK and adds In transit / Out for delivery / Delivered
//    fulfillment events with the courier's own dates.
// 2. Hand-sent parcels coming back: adds a "Returning to sender" / "Returned to sender" failure event.
// Shiprocket parcels are left alone; Shiprocket updates those itself.
//
// Writes only when SYNC_WRITE=on; otherwise it just reports what it would do.
// Env: SHOPIFY_SHOP, SHOPIFY_CLIENT_ID, SHOPIFY_API_SECRET (app needs write_fulfillments), SEVENTEENTRACK_API_KEY,
//      CRON_SECRET (required in production; Vercel Cron sends it as a Bearer token),
//      SYNC_WRITE=on to switch writes on, SYNC_DAYS (default 30) how far back to look.
export const config = { maxDuration: 60 };

const API_VERSION = '2025-10';

// Dev Dashboard apps get 24h tokens via the client credentials grant; cache per warm instance.
let cached = { token: null, expiresAt: 0 };
async function adminToken() {
  if (process.env.SHOPIFY_ADMIN_TOKEN) return process.env.SHOPIFY_ADMIN_TOKEN;
  if (cached.token && Date.now() < cached.expiresAt) return cached.token;
  const r = await fetch(`https://${process.env.SHOPIFY_SHOP}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.SHOPIFY_CLIENT_ID,
      client_secret: process.env.SHOPIFY_API_SECRET,
    }),
  });
  if (!r.ok) throw new Error(`token request failed: ${r.status}`);
  const { access_token, expires_in } = await r.json();
  cached = { token: access_token, expiresAt: Date.now() + (expires_in - 300) * 1000 };
  return access_token;
}

// Colour group for a timeline entry: rto, problem, delivered, ofd or transit.
const toneFor = (code, label) => {
  const k = `${code || ''} ${label || ''}`.toUpperCase();
  if (/RTO|RETURN/.test(k)) return 'rto';
  if (/UNDELIVERED|ATTEMPT|FAIL|LOST|CANCEL|DELAY|MISROUTE|PROBLEM/.test(k)) return 'problem';
  if (/DELIVERED/.test(k)) return 'delivered';
  if (/OUT.FOR.DELIVERY|OUT_FOR_DELIVERY/.test(k)) return 'ofd';
  return 'transit';
};
// Optional: carrier-neutral tracking for parcels sent by hand (India Post counter bookings, DTDC)
// via the 17TRACK API. A number is registered once (one quota each), then read back on later
// lookups. Off until SEVENTEENTRACK_API_KEY exists.
const T17 = 'https://api.17track.net/track/v2.4';
// 17TRACK allows about 3 requests a second: space calls out and retry once on 429.
let t17Next = 0;
async function t17(path, body, retry = true) {
  const wait = t17Next - Date.now();
  t17Next = Math.max(Date.now(), t17Next) + 400;
  if (wait > 0) await new Promise((ok) => setTimeout(ok, wait));
  const r = await fetch(`${T17}/${path}`, {
    method: 'POST', headers: { '17token': process.env.SEVENTEENTRACK_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  const j = await r.json().catch(() => null);
  if (r.status === 429 && retry) { await new Promise((ok) => setTimeout(ok, 1500)); return t17(path, body, false); }
  if (!r.ok || j?.code !== 0) { console.error('17track', path, r.status, j?.code); return null; }
  for (const x of j.data?.rejected || []) console.error('17track rejected', path, x.number, x.error?.code, x.error?.message);
  return j.data;
}
const t17Tone = (stage, sub, text) => {
  const k = `${stage || ''} ${sub || ''}`;
  if (/Return/i.test(k)) return 'rto';
  if (/DeliveryFailure|Exception|Expired/i.test(k)) return 'problem';
  if (/Delivered/i.test(k)) return 'delivered';
  if (/OutForDelivery/i.test(k)) return 'ofd';
  return toneFor(null, text);
};
// 17TRACK carrier keys, so numbers it can't auto-detect (DTDC) still register.
const T17_CARRIERS = [[/dtdc/i, 100069], [/india\s*post/i, 9021]];
const t17Switched = new Set();
const T17_TAG = 'parakkat';
async function aggregatorScans(awb, company) {
  if (!process.env.SEVENTEENTRACK_API_KEY || !awb) return null;
  try {
    const carrier = T17_CARRIERS.find(([re]) => re.test(company || ''))?.[1];
    let data = await t17('gettrackinfo', [{ number: awb }]);
    if (data && !data.accepted?.length) {
      // Not registered yet: register now; scans usually appear on a later lookup.
      await t17('register', [{ number: awb, tag: T17_TAG, ...(carrier && { carrier }) }]);
      data = await t17('gettrackinfo', [{ number: awb }]);
    }
    const accepted = data?.accepted?.[0];
    const info = accepted?.track_info;
    const raw = (info?.tracking?.providers || []).flatMap((p) => p.events || []);
    // Auto-detection can pick the wrong carrier (DTDC numbers were matched to GLS Italy): switch it once.
    if (!raw.length && carrier && accepted?.carrier && accepted.carrier !== carrier && !t17Switched.has(awb)) {
      t17Switched.add(awb);
      const changed = await t17('changecarrier', [{ number: awb, carrier_old: accepted.carrier, carrier_new: carrier }]);
      console.log('17track changecarrier', awb, accepted.carrier, '->', carrier, changed?.accepted?.length ? 'ok' : 'failed');
      return null;
    }
    // DTDC numbers first registered under the wrong carrier stay "not found" after changecarrier;
    // a clean delete + re-register as DTDC (tagged so it happens only once) fixes that.
    if (!raw.length && carrier === 100069 && accepted?.carrier === carrier && !accepted.tag && !t17Switched.has(`re:${awb}`) && /NotFound/.test(info?.latest_status?.status || '')) {
      t17Switched.add(`re:${awb}`);
      const del = await t17('deletetrack', [{ number: awb, carrier }]);
      const reg = await t17('register', [{ number: awb, carrier, tag: T17_TAG }]);
      console.log('17track re-register', awb, del?.accepted?.length ? 'deleted' : 'delete failed', reg?.accepted?.length ? 'registered' : 'register failed');
      return null;
    }
    if (!raw.length) {
      if (info) console.log('17track no events', awb, info.latest_status?.status, info.latest_status?.sub_status, info.latest_status?.sub_status_descr || '', accepted?.carrier, `tag=${accepted?.tag || ''}`, info.tracking?.providers?.map((p) => `${p.provider?.key}:${p.provider?.name}`).join(','));
      return null;
    }
    const events = raw.map((e) => {
      const text = String(e.description || '').trim();
      const tone = t17Tone(e.stage, e.sub_status, text);
      const label = tone === 'rto'
        ? (/_Returned$/i.test(e.sub_status || '') || /deliver/i.test(text) ? 'Returned to sender' : 'Returning to sender')
        : text.replace(/^item\s+/i, '').replace(/\s+\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/, '').replace(/^\w/, (c) => c.toUpperCase()) || 'In transit';
      const at = e.time_iso || e.time_utc || null;
      return { at: at ? new Date(at).toISOString() : null, label, detail: tone === 'rto' && text !== label ? text : null, location: e.location || e.address?.city || null, tone };
    });
    const sorted = [...events].sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const status = info.latest_status?.status || '', sub = info.latest_status?.sub_status || '';
    const rtoDates = sorted.filter((e) => e.tone === 'rto').map((e) => e.at).filter(Boolean);
    const returned = rtoDates.length > 0 || /Return/i.test(sub);
    return {
      returned,
      returnComplete: returned && (/Returned/i.test(sub) || status === 'Delivered'),
      rtoStartedAt: rtoDates[0] || null, rtoLastAt: rtoDates.at(-1) || null,
      shippedAt: sorted[0]?.at || null,
      ofdAt: sorted.filter((e) => e.tone === 'ofd').at(-1)?.at || null,
      deliveredAt: !returned && status === 'Delivered' ? (sorted.filter((e) => e.tone === 'delivered').at(-1)?.at || sorted.at(-1)?.at || null) : null,
      etd: info.time_metrics?.estimated_delivery_date?.to || null,
      events,
    };
  } catch (err) {
    console.error('17track', err.message);
    return null;
  }
}

async function gql(query, variables) {
  const r = await fetch(`https://${process.env.SHOPIFY_SHOP}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await adminToken() },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (j.errors) throw new Error(`graphql: ${JSON.stringify(j.errors).slice(0, 300)}`);
  return j.data;
}

const ORDERS = `query Orders($q: String!, $after: String) {
  orders(first: 50, after: $after, query: $q, sortKey: CREATED_AT, reverse: true) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name tags
      fulfillments(first: 5) {
        id createdAt deliveredAt displayStatus
        trackingInfo(first: 2) { company number url }
        events(first: 30) { nodes { status happenedAt message } }
      }
    }
  }
}`;
const EVENT = `mutation Ev($e: FulfillmentEventInput!) {
  fulfillmentEventCreate(fulfillmentEvent: $e) { fulfillmentEvent { id } userErrors { field message } }
}`;

// Hand-sent numbers worth a 17TRACK lookup (each new number costs one of 100 free a month):
// postal EL123456789IN style, and DTDC V/D/Z + digits. Typos and notes are skipped.
const TRACKABLE = /^([A-Z]{2}\d{9}[A-Z]{2}|[A-Z]\d{8,11})$/i;
const DAY = 24 * 3600 * 1000;

// Runs fn over items with limited concurrency, so a run stays inside the function time limit.
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

// Decides which events a shipment still needs, given what Shopify already shows.
function plan(order, f, t, scans, source) {
  const have = f.events.nodes;
  const has = (s, re) => have.some((e) => e.status === s && (!re || re.test(e.message || '')));
  const actions = [];
  if (scans.returned) {
    const done = scans.returnComplete;
    const msg = done ? 'Returned to sender' : 'Returning to sender';
    if (!has('FAILURE', done ? /^Returned to sender/ : /to sender/)) {
      actions.push({ status: 'FAILURE', message: msg, happenedAt: (done ? scans.rtoLastAt : scans.rtoStartedAt) || new Date().toISOString() });
    }
    return actions;
  }
  if (f.displayStatus === 'DELIVERED' || has('DELIVERED')) return actions;
  if (scans.shippedAt && !has('IN_TRANSIT') && !scans.deliveredAt) {
    actions.push({ status: 'IN_TRANSIT', message: 'In transit', happenedAt: scans.shippedAt });
  }
  // Delivered / out for delivery send the customer an email, so skip scans older than 3 days
  // (old parcels on the first run) rather than send a stale "delivered" email.
  const fresh = (at) => Date.now() - Date.parse(at) < 3 * DAY;
  if (scans.deliveredAt) {
    if (fresh(scans.deliveredAt)) actions.push({ status: 'DELIVERED', message: 'Delivered', happenedAt: scans.deliveredAt });
  } else if (scans.ofdAt && fresh(scans.ofdAt) && !have.some((e) => e.status === 'OUT_FOR_DELIVERY' && e.happenedAt >= scans.ofdAt)) {
    actions.push({ status: 'OUT_FOR_DELIVERY', message: 'Out for delivery', happenedAt: scans.ofdAt });
  }
  return actions;
}

export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  // Only the cron secret can make a run that writes. Previews, and dry runs on a deployment's own
  // generated URL, may run by hand so team members can check what the job would do.
  const authed = !!secret && req.headers.authorization === `Bearer ${secret}`;
  const dry = req.query.dry === '1';
  const byHand = process.env.VERCEL_ENV === 'preview' || (dry && req.headers.host === process.env.VERCEL_URL);
  if (!authed && !byHand) return res.status(401).json({ error: 'unauthorized' });
  const write = process.env.SYNC_WRITE === 'on' && !dry && authed;
  const days = Number(process.env.SYNC_DAYS) || 30;
  const since = new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
  const only = req.query.order ? String(req.query.order).replace(/\D/g, '') : null;
  const q = only ? `name:${only}` : `created_at:>=${since} fulfillment_status:shipped`;

  const scopes = (await gql('{ currentAppInstallation { accessScopes { handle } } }')).currentAppInstallation.accessScopes.map((x) => x.handle);
  if (write && !scopes.includes('write_fulfillments')) {
    return res.status(500).json({ error: 'app is missing write_fulfillments', scopes });
  }
  const started = Date.now();
  const shipments = [];
  let after = null;
  do {
    const d = await gql(ORDERS, { q, after });
    for (const o of d.orders.nodes) {
      for (const f of o.fulfillments) {
        const t = f.trackingInfo[0];
        if (!t?.number) continue;
        t.number = t.number.trim();
        const source = /shiprocket/i.test(t.url || '') ? 'shiprocket' : 'hand';
        // Only hand-sent India Post / DTDC parcels; Shiprocket parcels already update themselves.
        const handCourier = T17_CARRIERS.some(([re]) => re.test(t.company || ''));
        if (source === 'shiprocket' || !handCourier || f.displayStatus === 'DELIVERED' || !TRACKABLE.test(t.number)) continue;
        shipments.push({ o, f, t, source });
      }
    }
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after);

  const results = await pool(shipments, 2, async ({ o, f, t, source }) => {
    if (Date.now() - started > 45000) return { order: o.name, number: t.number, skipped: 'time limit, next run' };
    const scans = await aggregatorScans(t.number, t.company);
    if (!scans) return { order: o.name, number: t.number, source, actions: [], note: 'no courier data yet' };
    const actions = plan(o, f, t, scans, source);
    const done = [];
    if (write) {
      for (const a of actions) {
        const r = await gql(EVENT, { e: { fulfillmentId: f.id, status: a.status, message: a.message, happenedAt: a.happenedAt } });
        const err = r.fulfillmentEventCreate.userErrors[0];
        done.push(err ? `${a.status} failed: ${err.message}` : `${a.status} added`);
      }
    }
    const courier = scans.returned ? (scans.returnComplete ? 'returned' : 'returning') : scans.deliveredAt ? `delivered ${scans.deliveredAt}` : scans.ofdAt ? 'out for delivery' : 'in transit';
    return { order: o.name, number: t.number, source, shopify: f.displayStatus, courier, actions, ...(write && { done }) };
  });

  const changed = results.filter((r) => r.actions?.length);
  console.log('sync-status', write ? 'WRITE' : 'DRY RUN', `checked=${results.length}`, `changes=${changed.length}`,
    JSON.stringify(changed.map((r) => [r.order, r.actions.map((a) => a.status), r.done])));
  res.status(200).json({ mode: write ? 'write' : 'dry-run', scopes, since, checked: results.length, changes: changed, all: req.query.all === '1' ? results : undefined });
}
