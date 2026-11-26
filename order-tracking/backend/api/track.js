// App proxy endpoint: storefront /apps/track -> https://<your-app>.vercel.app/api/track
// Env vars: SHOPIFY_SHOP (xxx.myshopify.com), SHOPIFY_CLIENT_ID, SHOPIFY_API_SECRET (the app's
//           client secret; verifies proxy signatures and gets Admin API tokens).
//           SHOPIFY_ADMIN_TOKEN is optional, for a legacy custom app with a fixed token.
//           SEVENTEENTRACK_API_KEY (optional) turns on tracking for parcels sent by hand (India Post,
//           DTDC, ...) that Shiprocket doesn't know about.
//           INDIAPOST_USERNAME / INDIAPOST_PASSWORD / INDIAPOST_BASE_URL (optional) turn on India Post
//           tracking for parcels booked at the post office rather than through Shiprocket.
//           INDIAPOST_TRACK_PATH overrides the single-article tracking path if the portal differs.
//           OUTBOUND_PROXY_URL (optional, http://user:pass@host:port) sends India Post calls through a
//           fixed-IP proxy, since India Post only accepts whitelisted IPs.
import crypto from 'node:crypto';

const API_VERSION = '2025-10';

const QUERY = `query TrackOrder($q: String!) {
  orders(first: 1, query: $q) {
    nodes {
      name email phone createdAt cancelledAt cancelReason statusPageUrl
      displayFulfillmentStatus displayFinancialStatus
      totalPriceSet { shopMoney { amount currencyCode } }
      shippingAddress { firstName city province zip phone }
      lineItems(first: 30) { nodes { id name variantTitle quantity unfulfilledQuantity image { url } } }
      fulfillments(first: 10) {
        createdAt inTransitAt deliveredAt estimatedDeliveryAt displayStatus
        trackingInfo(first: 3) { company number url }
        events(first: 30) { nodes { status happenedAt message city province estimatedDeliveryAt } }
        fulfillmentLineItems(first: 30) { nodes { quantity lineItem { id name variantTitle image { url } } } }
      }
    }
  }
}`;

// Shopify signs every app proxy request; reject anything not coming through the store.
function verifyProxySignature(query) {
  const { signature, ...rest } = query;
  if (!signature) return false;
  const message = Object.keys(rest).sort()
    .map((k) => `${k}=${Array.isArray(rest[k]) ? rest[k].join(',') : rest[k]}`)
    .join('');
  const digest = crypto.createHmac('sha256', process.env.SHOPIFY_API_SECRET).update(message).digest('hex');
  return digest.length === signature.length &&
    crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(signature));
}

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

const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);

function contactMatches(order, contact) {
  const c = contact.trim().toLowerCase();
  if (c.includes('@')) return !!order.email && order.email.toLowerCase() === c;
  const digits = last10(c);
  return digits.length === 10 &&
    [order.phone, order.shippingAddress?.phone].some((p) => last10(p) === digits);
}

const EVENT_LABELS = {
  LABEL_PRINTED: 'Shipping label created', LABEL_PURCHASED: 'Shipping label created',
  READY_FOR_PICKUP: 'Ready for pickup', CONFIRMED: 'Packed and ready to ship',
  IN_TRANSIT: 'Shipped', OUT_FOR_DELIVERY: 'Out for delivery',
  ATTEMPTED_DELIVERY: 'Delivery attempted', DELAYED: 'Delayed',
  DELIVERED: 'Delivered', FAILURE: 'Delivery problem', CARRIER_PICKED_UP: 'Picked up by courier',
  PICKED_UP: 'Picked up',
};
const humanize = (s) => EVENT_LABELS[s] || String(s || '').toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
const place = (e) => [e.city, e.province].filter(Boolean).join(', ') || null;
const img = (i) => i?.image?.url || null;

// Shiprocket status codes shown in words; codes mapped to null show the scan's own text.
const SR_LABELS = {
  OUT_FOR_PICKUP: 'Pickup scheduled', PICKUP_SCHEDULED: 'Pickup scheduled', PICKED_UP: 'Picked up by courier',
  SHIPPED: 'Shipped', IN_TRANSIT: null, REACHED_DESTINATION_HUB: 'Reached delivery hub', REACHED_AT_DESTINATION_HUB: 'Reached delivery hub',
  OUT_FOR_DELIVERY: 'Out for delivery', UNDELIVERED: 'Delivery attempted', DELIVERED: 'Delivered',
  DELAYED: 'Delayed', MISROUTED: 'Rerouted', CANCELLED: 'Shipment cancelled', LOST: 'Shipment lost',
  RTO_INITIATED: 'Return to sender started', RTO_IN_TRANSIT: 'Returning to sender', RTO_OFD: 'Returning to sender',
  RTO_NDR: 'Returning to sender', RTO_DELIVERED: 'Returned to sender',
};
// Colour group for a timeline entry: rto, problem, delivered, ofd or transit.
const toneFor = (code, label) => {
  const k = `${code || ''} ${label || ''}`.toUpperCase();
  if (/RTO|RETURN/.test(k)) return 'rto';
  if (/UNDELIVERED|ATTEMPT|FAIL|LOST|CANCEL|DELAY|MISROUTE|PROBLEM/.test(k)) return 'problem';
  if (/DELIVERED/.test(k)) return 'delivered';
  if (/OUT.FOR.DELIVERY|OUT_FOR_DELIVERY/.test(k)) return 'ofd';
  return 'transit';
};
const srLabel = (code, activity) => {
  const key = String(code || '').toUpperCase().replace(/[\s-]+/g, '_');
  if (key in SR_LABELS) return SR_LABELS[key] || activity || 'In transit';
  if (/^RTO/.test(key)) return 'Returning to sender';
  return /^[A-Z_]+$/.test(code || '') ? humanize(code) : (code || activity);
};
// Shiprocket dates are IST wall-clock strings ("2026-09-29 11:42:03").
const istToIso = (v) => {
  if (!v) return null;
  const d = new Date(String(v).trim().replace(' ', 'T') + '+05:30');
  return isNaN(d) ? null : d.toISOString();
};

// Optional: detailed courier scans from Shiprocket (SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD
// for a Shiprocket API user). Without them the timeline uses the milestones Shiprocket
// already pushes to Shopify.
let sr = { token: null, expiresAt: 0 };
async function shiprocketScans(awb) {
  const { SHIPROCKET_EMAIL: email, SHIPROCKET_PASSWORD: password } = process.env;
  if (!email || !password || !awb) return null;
  try {
    if (!sr.token || Date.now() > sr.expiresAt) {
      const r = await fetch('https://apiv2.shiprocket.in/v1/external/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }), signal: AbortSignal.timeout(4000),
      });
      const j = await r.json();
      if (!j.token) { console.error('shiprocket login failed', r.status); return null; }
      sr = { token: j.token, expiresAt: Date.now() + 8 * 24 * 3600 * 1000 };
    }
    const r = await fetch(`https://apiv2.shiprocket.in/v1/external/courier/track/awb/${encodeURIComponent(awb)}`, {
      headers: { Authorization: `Bearer ${sr.token}` }, signal: AbortSignal.timeout(4000),
    });
    if (r.status === 401) sr.token = null;
    const td = (await r.json())?.tracking_data;
    if (!td) return null;
    const activities = td.shipment_track_activities || [];
    const current = String(td.shipment_track?.[0]?.current_status || activities[0]?.['sr-status-label'] || '').toUpperCase();
    const rtoDates = activities.filter((a) => /^RTO/i.test(a['sr-status-label'] || '')).map((a) => istToIso(a.date)).filter(Boolean).sort();
    return {
      rtoStartedAt: rtoDates[0] || null,
      rtoLastAt: rtoDates.at(-1) || null,
      etd: istToIso(td.etd),
      returned: /RTO/.test(current) || activities.some((a) => /^RTO/i.test(a['sr-status-label'] || '')),
      returnComplete: /RTO.?DELIVERED/.test(current) || activities.some((a) => /^RTO_DELIVERED$/i.test(a['sr-status-label'] || '')),
      events: activities.map((a) => {
        const code = a['sr-status-label'] !== 'NA' ? a['sr-status-label'] : null;
        const label = srLabel(code, a.activity);
        return { at: istToIso(a.date), label, detail: a.activity && a.activity !== label ? a.activity : null, location: a.location || null, tone: toneFor(code, label) };
      }),
    };
  } catch (err) {
    console.error('shiprocket', err.message);
    return null;
  }
}

// Optional: carrier-neutral tracking for parcels sent by hand (India Post counter bookings, DTDC)
// via the 17TRACK API. A number is registered once (one quota each), then read back on later
// lookups. Off until SEVENTEENTRACK_API_KEY exists.
const T17 = 'https://api.17track.net/track/v2.4';
async function t17(path, body) {
  const r = await fetch(`${T17}/${path}`, {
    method: 'POST', headers: { '17token': process.env.SEVENTEENTRACK_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  const j = await r.json().catch(() => null);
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

// Optional: India Post single-article tracking, used only when Shiprocket has nothing for a
// number (parcels booked at the post office by hand). Off until INDIAPOST_* env vars exist.
const IP_ARTICLE = /^[A-Z]{2}\d{9}IN$/;
let ip = { token: null, refresh: null, expiresAt: 0 };
let proxied;
async function ipFetch(url, init) {
  const opts = { ...init, signal: AbortSignal.timeout(5000) };
  const proxy = process.env.OUTBOUND_PROXY_URL;
  if (!proxy) return fetch(url, opts);
  if (!proxied) {
    const { ProxyAgent, fetch: proxyFetch } = await import('undici');
    proxied = { agent: new ProxyAgent(proxy), fetch: proxyFetch };
  }
  return proxied.fetch(url, { ...opts, dispatcher: proxied.agent });
}
const pick = (o, ...keys) => {
  if (!o || typeof o !== 'object') return undefined;
  for (const k of Object.keys(o)) if (keys.includes(k.toLowerCase().replace(/[^a-z]/g, ''))) return o[k];
  return undefined;
};
const unwrap = (j) => (j && typeof j === 'object' && j.data && typeof j.data === 'object' ? j.data : j);
async function indiaPostToken() {
  const { INDIAPOST_USERNAME: username, INDIAPOST_PASSWORD: password, INDIAPOST_BASE_URL: base } = process.env;
  if (ip.token && Date.now() < ip.expiresAt) return ip.token;
  const tryAuth = async (path, body) => {
    const r = await ipFetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = unwrap(await r.json().catch(() => null));
    const token = pick(j, 'accesstoken', 'token');
    if (!token) { console.error('indiapost auth failed', path, r.status); return null; }
    const ttl = Number(pick(j, 'expiresin')) || 900;
    ip = { token, refresh: pick(j, 'refreshtoken') || ip.refresh, expiresAt: Date.now() + (ttl - 60) * 1000 };
    return token;
  };
  if (ip.refresh) {
    const t = await tryAuth('/v1/access/TokenWithRtoken', { refresh_token: ip.refresh }).catch(() => null);
    if (t) return t;
  }
  return tryAuth('/v1/access/login', { username, password });
}
// India Post dates come as "dd-mm-yyyy" / "dd/mm/yyyy" (+ "HH:mm[:ss]") or ISO, in IST.
const ipDate = (date, time) => {
  const d = String(date || '').trim(), t = String(time || '').trim();
  const m = d.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?))?/);
  const iso = m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}T${(m[4] || t || '00:00').padStart(5, '0')}` : d;
  const v = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}${/T\d/.test(iso) ? '' : 'T' + (t || '00:00')}+05:30`);
  return isNaN(v) ? null : v.toISOString();
};
const findEvents = (j, depth = 0) => {
  if (!j || depth > 4) return [];
  if (Array.isArray(j)) return j.length && typeof j[0] === 'object' && (pick(j[0], 'event', 'eventname', 'eventtype', 'status') !== undefined) ? j : j.flatMap((x) => findEvents(x, depth + 1));
  if (typeof j === 'object') return Object.values(j).flatMap((v) => findEvents(v, depth + 1));
  return [];
};
const yes = (v) => v === true || /^(y|yes|true|1)$/i.test(String(v ?? '').trim());
async function indiaPostScans(awb) {
  const { INDIAPOST_USERNAME, INDIAPOST_PASSWORD, INDIAPOST_BASE_URL: base, INDIAPOST_TRACK_PATH } = process.env;
  if (!INDIAPOST_USERNAME || !INDIAPOST_PASSWORD || !base || !IP_ARTICLE.test(awb || '')) return null;
  try {
    const token = await indiaPostToken();
    if (!token) return null;
    const path = (INDIAPOST_TRACK_PATH || '/v1/tracking/{awb}').replace('{awb}', encodeURIComponent(awb));
    const r = await ipFetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    if (r.status === 401) ip.token = null;
    if (!r.ok) { console.error('indiapost track', r.status); return null; }
    const rows = findEvents(await r.json());
    if (!rows.length) return null;
    const events = rows.map((e) => {
      const name = String(pick(e, 'event', 'eventname', 'eventtype', 'status') || '').trim();
      const office = pick(e, 'office', 'officename', 'eventoffice', 'location');
      const remarks = pick(e, 'remarks', 'remark', 'description');
      const rts = yes(pick(e, 'rts', 'rtsflag', 'isrts')) || /return(ed)? to sender|\bRTS\b/i.test(`${name} ${remarks || ''}`);
      const label = rts ? (/deliver/i.test(name) ? 'Returned to sender' : 'Returning to sender') : name.replace(/^item\s+/i, '').replace(/^\w/, (c) => c.toUpperCase());
      return {
        at: ipDate(pick(e, 'date', 'eventdate', 'eventdatetime', 'datetime', 'timestamp'), pick(e, 'time', 'eventtime')),
        label, detail: remarks && remarks !== name ? String(remarks) : null,
        location: office ? String(office).replace(/\s+/g, ' ').trim() : null,
        tone: rts ? 'rto' : toneFor(null, name), rts, name,
      };
    }).filter((e) => e.at || e.label);
    const sorted = [...events].sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const rtsDates = sorted.filter((e) => e.rts).map((e) => e.at).filter(Boolean);
    const firstOf = (re) => sorted.find((e) => !e.rts && re.test(e.name))?.at || null;
    const lastOf = (re) => sorted.filter((e) => !e.rts && re.test(e.name)).at(-1)?.at || null;
    return {
      source: 'indiapost',
      returned: rtsDates.length > 0,
      returnComplete: sorted.some((e) => e.rts && /deliver/i.test(e.name)),
      rtoStartedAt: rtsDates[0] || null, rtoLastAt: rtsDates.at(-1) || null,
      shippedAt: sorted[0]?.at || null,
      ofdAt: lastOf(/out for delivery|sent for delivery/i),
      deliveredAt: rtsDates.length ? null : firstOf(/^(item\s+)?delivered|delivery confirmed/i),
      etd: null,
      events: events.map(({ rts, name, ...e }) => e),
    };
  } catch (err) {
    console.error('indiapost', err.message);
    return null;
  }
}

// Order-level progress: Ordered > Packed > Shipped > Out for delivery > Delivered.
function buildProgress(order, shipments) {
  const all = (s) => shipments.filter((x) => !x.returned || s !== 'DELIVERED').flatMap((x) => x.rawEvents).filter((e) => e.status === s).map((e) => e.happenedAt).sort();
  const first = (arr) => arr[0] || null;
  const delivered = shipments.length && shipments.every((s) => s.deliveredAt) ? shipments.map((s) => s.deliveredAt).sort().at(-1) : null;
  // Hand-booked parcels are often entered in Shopify after the courier's first scan.
  const packedAt = first(shipments.flatMap((s) => [s.createdAt, s.inTransitAt]).filter(Boolean).sort()) ||
    (['IN_PROGRESS', 'PENDING_FULFILLMENT'].includes(order.displayFulfillmentStatus) ? order.createdAt : null);
  const steps = [
    { key: 'ordered', label: 'Ordered', at: order.createdAt },
    { key: 'packed', label: 'Packed', at: packedAt },
    { key: 'shipped', label: 'Shipped', at: first(shipments.map((s) => s.inTransitAt).filter(Boolean).sort()) || first(all('IN_TRANSIT')) },
    { key: 'out_for_delivery', label: 'Out for delivery', at: first(all('OUT_FOR_DELIVERY').reverse()) || first(shipments.map((s) => s.ofdAt).filter(Boolean).sort().reverse()) },
    { key: 'delivered', label: 'Delivered', at: delivered },
  ];
  // A parcel coming back to us replaces the Delivered step with a return step.
  if (shipments.length && shipments.every((s) => s.returned)) {
    const done = shipments.every((s) => s.returnComplete);
    steps[4] = {
      key: 'returned', label: done ? 'Returned to sender' : 'Returning to sender', problem: true,
      at: (done ? shipments.map((s) => s.rtoLastAt) : shipments.map((s) => s.rtoStartedAt)).filter(Boolean).sort().at(-1) || new Date().toISOString(),
    };
  }
  // A later step being reached implies the earlier ones happened.
  let current = 0;
  steps.forEach((s, i) => { if (s.at) current = i; });
  steps.forEach((s, i) => { s.done = i <= current; });
  return { steps, current };
}

function headlineFor(order, current, shipments, expected) {
  if (order.cancelledAt) return { tone: 'negative', title: 'Order cancelled', sub: null };
  const attempted = shipments.some((s) => !s.deliveredAt && s.lastStatus === 'ATTEMPTED_DELIVERY');
  if (shipments.length && shipments.every((s) => s.returned)) {
    return shipments.every((s) => s.returnComplete)
      ? { tone: 'negative', title: 'Returned to sender', sub: 'The courier could not deliver this order and it has come back to us. Please contact us and we will arrange redelivery or a refund.' }
      : { tone: 'attention', title: 'Returning to sender', sub: 'The courier could not deliver this order and is sending it back to us. Please contact us to arrange redelivery.' };
  }
  if (current === 4) return { tone: 'positive', title: 'Delivered', sub: 'Your order has been delivered.' };
  if (attempted) return { tone: 'attention', title: 'Delivery attempted', sub: 'The courier will try again. You can also contact the courier using the tracking link.' };
  if (current === 3) return { tone: 'progress', title: 'Arriving today', sub: 'Your order is out for delivery.' };
  if (current === 2) return { tone: 'progress', title: expected ? 'On the way' : 'Shipped', sub: expected ? null : 'Your order is on its way.' };
  if (current === 1) return { tone: 'progress', title: 'Preparing for dispatch', sub: 'Your order is being packed.' };
  return { tone: 'progress', title: 'Order confirmed', sub: 'We have received your order and will pack it soon.' };
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');

  const { SHOPIFY_SHOP, SHOPIFY_API_SECRET, SHOPIFY_CLIENT_ID, SHOPIFY_ADMIN_TOKEN } = process.env;
  if (!SHOPIFY_SHOP || !SHOPIFY_API_SECRET || !(SHOPIFY_CLIENT_ID || SHOPIFY_ADMIN_TOKEN)) {
    return res.status(503).json({ error: 'Order tracking is not configured yet.' });
  }
  if (!verifyProxySignature(req.query)) return res.status(401).json({ error: 'Unauthorized' });

  const orderNo = String(req.query.order || '').replace(/[^0-9A-Za-z-]/g, '');
  const contact = String(req.query.contact || '');
  if (!orderNo || !contact) return res.status(400).json({ error: 'Please enter your order number and email or phone.' });

  let order;
  try {
    const r = await fetch(`https://${SHOPIFY_SHOP}/admin/api/${API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await adminToken() },
      body: JSON.stringify({ query: QUERY, variables: { q: `name:#${orderNo}` } }),
    });
    const json = await r.json();
    if (json.errors) throw new Error(JSON.stringify(json.errors));
    order = json?.data?.orders?.nodes?.[0];
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: 'Order tracking is temporarily unavailable. Please try again shortly.' });
  }

  // Same message for "no such order" and "wrong email" so order numbers can't be probed.
  if (!order || !contactMatches(order, contact)) {
    return res.status(404).json({ error: "We couldn't find an order with those details. Please check and try again." });
  }

  const shipments = await Promise.all(order.fulfillments
    .filter((f) => !['CANCELED', 'FAILURE'].includes(f.displayStatus) || f.deliveredAt)
    .map(async (f) => {
      const t = f.trackingInfo[0] || {};
      const rawEvents = f.events.nodes;
      let scans = await shiprocketScans(t.number);
      if (!scans?.events?.length && !/shiprocket/i.test(t.url || '')) scans = (await aggregatorScans(t.number, t.company)) || scans;
      if (!scans?.events?.length) scans = (await indiaPostScans(t.number)) || scans;
      // Parcels booked by hand (not via Shiprocket, no scans) count as shipped once they have a tracking number.
      const handBooked = !scans?.events?.length && !!t.number && !rawEvents.length && !/shiprocket/i.test(t.url || '');
      const events = scans?.events?.length
        ? scans.events
        : rawEvents.map((e) => ({ at: e.happenedAt, label: humanize(e.status), detail: e.message || null, location: place(e), tone: toneFor(e.status) }));
      events.sort((a, b) => String(b.at).localeCompare(String(a.at)));
      const returned = !!scans?.returned;
      return {
        createdAt: f.createdAt, rawEvents,
        inTransitAt: f.inTransitAt || scans?.shippedAt || (handBooked ? f.createdAt : null),
        // Courier's own delivery time beats the date staff marked a hand-booked parcel delivered.
        deliveredAt: returned ? null : (scans?.deliveredAt || f.deliveredAt || null),
        ofdAt: scans?.ofdAt || null,
        returned, returnComplete: !!scans?.returnComplete,
        rtoStartedAt: scans?.rtoStartedAt || null, rtoLastAt: scans?.rtoLastAt || null,
        lastStatus: rawEvents.at(-1)?.status || f.displayStatus,
        status: returned ? (scans.returnComplete ? 'Returned to sender' : 'Returning to sender') : (scans?.deliveredAt && !f.deliveredAt ? 'Delivered' : handBooked && f.displayStatus === 'FULFILLED' ? 'Shipped' : humanize(f.displayStatus)),
        courier: t.company ? t.company.replace(/[_-]+\s*$/, '').replace(/_/g, ' ').trim() : null,
        awb: t.number || null,
        url: t.url || null,
        expected: f.estimatedDeliveryAt || rawEvents.map((e) => e.estimatedDeliveryAt).filter(Boolean).at(-1) || scans?.etd || null,
        events,
        items: f.fulfillmentLineItems.nodes.map((n) => ({ name: n.lineItem.name, variant: n.lineItem.variantTitle, quantity: n.quantity, image: img(n.lineItem) })),
      };
    }));

  const { steps, current } = buildProgress(order, shipments);
  const expected = current < 4 ? shipments.filter((s) => !s.returned).map((s) => s.expected).filter(Boolean).sort().at(-1) || null : null;
  const pending = order.lineItems.nodes.filter((i) => i.unfulfilledQuantity > 0)
    .map((i) => ({ name: i.name, variant: i.variantTitle, quantity: i.unfulfilledQuantity, image: img(i) }));
  const money = order.totalPriceSet?.shopMoney;
  const ship = order.shippingAddress;

  return res.status(200).json({
    name: order.name,
    createdAt: order.createdAt,
    cancelled: !!order.cancelledAt,
    headline: headlineFor(order, current, shipments, expected),
    expectedDelivery: expected,
    deliveredAt: steps[4].key === 'delivered' ? steps[4].at : null,
    steps: steps.map(({ key, label, at, done, problem }) => ({ key, label, at, done, problem: !!problem })),
    current,
    shipments: shipments.map(({ rawEvents, lastStatus, createdAt, inTransitAt, ofdAt, returnComplete, rtoLastAt, ...s }) => s),
    pendingItems: pending,
    total: money ? { amount: money.amount, currency: money.currencyCode } : null,
    payment: order.displayFinancialStatus,
    shipTo: ship ? { name: ship.firstName, city: ship.city, province: ship.province, zip: ship.zip } : null,
    statusPageUrl: order.statusPageUrl,
  });
}
