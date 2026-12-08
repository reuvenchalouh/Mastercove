const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

// Abandoned-checkout capture.
//   POST  (from checkout.html when the shopper types their email) → saves/updates the checkout in checkout_leads
//   GET ?restore=<id>&t=<token>  → returns that checkout's cart, so the "Complete your order" link in the
//                                  reminder email refills the cart on any device
//   GET ?stop=<id>&t=<token>     → the shopper opts out of reminder emails (recorded in subscribers)
// checkout-reminders.js sends the one reminder email and matches checkouts to orders.

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const leadToken = (id) => crypto.createHmac('sha256', process.env.SUPABASE_SERVICE_KEY || 'mc').update('lead:' + id).digest('hex').slice(0, 24);
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i;
const clip = (v, n) => String(v == null ? '' : v).slice(0, n);

const page = (title, msg) => ({
  statusCode: 200,
  headers: { 'Content-Type': 'text/html; charset=utf-8' },
  body: `<!DOCTYPE html><html><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="robots" content="noindex"/><title>${title} | Master Cove</title></head>
<body style="margin:0;background:#FFFFFF;font-family:Helvetica,Arial,sans-serif;color:#000000;">
<div style="max-width:480px;margin:80px auto;border:1px solid #DDD5C8;border-radius:6px;padding:36px;text-align:center;">
<img src="https://mastercove.com/android-chrome-192x192.png" alt="Master Cove" width="56" height="56" style="border-radius:50%;"/>
<h1 style="font-family:Georgia,serif;font-weight:400;font-size:24px;margin:18px 0 10px;color:#000000;">${title}</h1>
<p style="font-size:16px;line-height:1.6;color:#000000;margin:0 0 22px;">${msg}</p>
<a href="https://mastercove.com/" style="display:inline-block;background:#1C1A17;color:#fff;text-decoration:none;padding:12px 26px;font-size:14px;">Back to Master Cove</a>
</div></body></html>`
});

// Every price a product can be sold at (base, finishes, fabrics, sizes)
function allPrices(p) {
  const out = new Set();
  const add = (v) => { const n = Number(v); if (n > 0) out.add(Math.round(n * 100)); };
  add(p.price);
  const walk = (list) => (Array.isArray(list) ? list : []).forEach((o) => {
    if (!o || typeof o !== 'object') return;
    add(o.price); walk(o.finishes); walk(o.fabrics); walk(o.sizes);
  });
  walk(p.finishes); walk(p.top_sizes);
  return out;
}

async function saveLead(body) {
  const sid = clip(body.sid, 64);
  const email = clip(body.email, 254).trim().toLowerCase();
  if (!/^[a-z0-9-]{8,64}$/i.test(sid) || !EMAIL_RE.test(email)) return { statusCode: 400, body: '{"ok":false}' };
  const raw = (Array.isArray(body.items) ? body.items : []).slice(0, 20);
  const ids = [...new Set(raw.map((i) => i && i.id).filter(Boolean))].slice(0, 20);
  if (!ids.length) return { statusCode: 200, body: '{"ok":true}' };
  const { data: prods } = await supabase.from('products').select('id,name,price,img,finishes,top_sizes,status').in('id', ids);
  const byId = new Map((prods || []).map((p) => [String(p.id), p]));
  // Keep the shopper's own cart lines (so the email link can refill the cart exactly), but take names from
  // the database and only accept a price the product is really sold at — the email never shows invented text.
  let value = 0;
  const items = [];
  for (const i of raw) {
    const p = i && byId.get(String(i.id));
    if (!p) continue;
    const qty = Math.min(Math.max(parseInt(i.qty, 10) || 1, 1), 20);
    const cents = Math.round(Number(i.price) * 100);
    const price = allPrices(p).has(cents) ? cents / 100 : Number(p.price) || 0;
    value += price * qty;
    items.push({
      key: clip(i.key, 200), id: p.id, name: p.name, sub: clip(i.sub, 120), finish: clip(i.finish, 60), fabric: clip(i.fabric, 60),
      size: clip(i.size, 60), price, qty, img: /^https:\/\//.test(String(i.img || '')) ? clip(i.img, 400) : (p.img || ''),
      shipping: Number(i.shipping) > 0 ? Math.min(Number(i.shipping), 2000) : 0, supplierLink: clip(i.supplierLink, 400)
    });
  }
  if (!items.length) return { statusCode: 200, body: '{"ok":true}' };
  const row = { session_id: sid, email, name: clip(body.name, 80).trim() || null, items, cart_value: Math.round(value * 100) / 100, updated_at: new Date().toISOString() };
  // Never overwrite a checkout that was already reminded or ordered
  const { data: existing } = await supabase.from('checkout_leads').select('id,reminded_at,order_number').eq('session_id', sid).limit(1);
  if (existing && existing.length) {
    if (existing[0].reminded_at || existing[0].order_number) return { statusCode: 200, body: '{"ok":true}' };
    await supabase.from('checkout_leads').update(row).eq('id', existing[0].id);
  } else {
    await supabase.from('checkout_leads').insert(row);
  }
  return { statusCode: 200, body: '{"ok":true}' };
}

exports.handler = async function (event) {
  try {
    const q = event.queryStringParameters || {};
    if (event.httpMethod === 'POST' && !q.stop) {
      if ((event.body || '').length > 40000) return { statusCode: 413, body: '{"ok":false}' };
      return await saveLead(JSON.parse(event.body || '{}'));
    }
    if (q.restore) {
      const id = String(q.restore);
      if (String(q.t || '') !== leadToken(id)) return { statusCode: 403, body: '{"items":[]}' };
      const { data } = await supabase.from('checkout_leads').select('items').eq('id', id).limit(1);
      return { statusCode: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify({ items: (data && data[0] && data[0].items) || [] }) };
    }
    if (q.stop) {
      const id = String(q.stop);
      if (String(q.t || '') !== leadToken(id)) return page('Link not valid', 'This link is not valid. Reply to any of our emails and we will take you off the list right away.');
      const { data } = await supabase.from('checkout_leads').select('email').eq('id', id).limit(1);
      const email = data && data[0] && data[0].email;
      if (email) {
        const now = new Date().toISOString();
        const { data: sub } = await supabase.from('subscribers').select('id').eq('email', email).limit(1);
        if (sub && sub.length) await supabase.from('subscribers').update({ unsubscribed_at: now }).eq('id', sub[0].id);
        else await supabase.from('subscribers').insert({ email, source: 'checkout-optout', page: '/checkout', unsubscribed_at: now });
        await supabase.from('checkout_leads').update({ reminder_status: 'skipped:optout' }).eq('email', email).is('reminded_at', null);
      }
      if (event.httpMethod === 'POST') return { statusCode: 200, body: 'ok' };
      return page("You're unsubscribed", 'You will not get any more cart reminders or promotional emails from Master Cove. Order and shipping updates are not affected.');
    }
    return { statusCode: 400, body: 'Bad request' };
  } catch (e) {
    console.error('checkout-lead error:', e.message);
    return { statusCode: 200, body: '{"ok":false}' };
  }
};
