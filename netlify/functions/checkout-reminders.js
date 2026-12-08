const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { Resend } = require('resend');

// Abandoned-checkout reminder: ONE friendly email, about 2 hours after a shopper typed their email at
// checkout and left without paying. Runs every 30 minutes (schedule in netlify.toml).
//
// MODE 'preview': nothing goes to shoppers — each reminder is sent only to the store inbox, marked
//                 [Preview], so the owner can see exactly what shoppers would get.
// MODE 'live':    reminders go to shoppers (with a copy to the store inbox).
const MODE = 'preview';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const resend = new Resend(process.env.RESEND_API_KEY);
const FROM = 'Master Cove <orders@mastercove.com>';
const REPLY_TO = 'support@mastercove.com';
const STORE_INBOX = 'mastercovestore@gmail.com';
const SITE = 'https://mastercove.com';
const FN = SITE + '/.netlify/functions/checkout-lead';
const HOUR = 60 * 60 * 1000;
const WAIT_HOURS = 2;      // send this long after the shopper's last activity at checkout
const GIVE_UP_HOURS = 48;  // don't remind about checkouts older than this
const leadToken = (id) => crypto.createHmac('sha256', process.env.SUPABASE_SERVICE_KEY || 'mc').update('lead:' + id).digest('hex').slice(0, 24);
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const money = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function buildEmail(lead, items) {
  const first = esc(String(lead.name || '').trim().split(/\s+/)[0] || '');
  const restore = `${SITE}/checkout.html?restore=${lead.id}&t=${leadToken(lead.id)}`;
  const stop = `${FN}?stop=${lead.id}&t=${leadToken(lead.id)}`;
  const one = items.length === 1;
  const subject = one ? `Still thinking about ${items[0].name}?` : 'You left some pieces in your cart';
  const total = items.reduce((s, i) => s + Number(i.price) * (Number(i.qty) || 1), 0);
  const delivery = items.some((i) => Number(i.shipping) > 0)
    ? 'Delivery charges, if any, are shown at checkout before you pay.'
    : 'Your cart ships free.';
  const rows = items.map((i) => `
      <tr>
        <td style="padding:12px 0;border-bottom:1px solid #E6E0D6;width:96px;vertical-align:top;">${i.img ? `<img src="${esc(i.img)}" alt="${esc(i.name)}" width="84" style="width:84px;height:84px;object-fit:cover;border-radius:4px;display:block;"/>` : ''}</td>
        <td style="padding:12px 0 12px 12px;border-bottom:1px solid #E6E0D6;vertical-align:top;color:#000000;font-size:16px;line-height:1.45;">
          <a href="${i.slug ? SITE + '/products/' + encodeURIComponent(i.slug) : SITE + '/product-detail.html?id=' + encodeURIComponent(i.id)}" style="color:#000000;font-weight:bold;text-decoration:none;">${esc(i.name)}</a>
          ${i.sub ? `<div style="font-size:14px;color:#000000;">${esc(i.sub)}</div>` : ''}
          <div style="font-size:14px;color:#000000;">Qty ${Number(i.qty) || 1} · ${money(i.price)}</div>
        </td>
      </tr>`).join('');
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"/></head>
<body style="margin:0;background:#FFFFFF;font-family:Helvetica,Arial,sans-serif;color:#000000;">
  <div style="max-width:560px;margin:24px auto;padding:0 20px;">
    <div style="text-align:center;padding:12px 0 18px;border-bottom:2px solid #6B4C35;">
      <img src="${SITE}/android-chrome-192x192.png" alt="Master Cove" width="56" height="56" style="width:56px;height:56px;border-radius:50%;"/>
    </div>
    <h1 style="font-family:Georgia,serif;font-size:24px;font-weight:normal;color:#000000;margin:24px 0 12px;">${first ? `Hi ${first},` : 'Hi there,'}</h1>
    <p style="font-size:16px;line-height:1.6;color:#000000;margin:0 0 8px;">You started checking out at Master Cove but didn't get to finish. We saved your cart, so you can pick up right where you left off.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:12px 0 6px;">${rows}</table>
    <p style="font-size:16px;color:#000000;margin:10px 0 4px;"><strong>Cart total: ${money(total)}</strong></p>
    <p style="font-size:14px;color:#000000;margin:0 0 22px;">${delivery} 30-day returns on most items.</p>
    <div style="text-align:center;margin:8px 0 26px;">
      <a href="${restore}" style="display:inline-block;background:#1C1A17;color:#FFFFFF;text-decoration:none;padding:15px 34px;border-radius:3px;font-size:16px;">Complete your order</a>
    </div>
    <p style="font-size:15px;line-height:1.6;color:#000000;margin:0 0 24px;">Have a question about size, delivery or materials? Just reply to this email or call us at (347) 206-0372 — you'll reach a real person.</p>
    <p style="font-size:12px;line-height:1.6;color:#000000;border-top:1px solid #E6E0D6;padding-top:14px;margin:0;">Master Cove LLC · Brooklyn, NY. You're getting this one-time reminder because you entered your email at checkout. <a href="${stop}" style="color:#000000;">Unsubscribe</a></p>
  </div>
</body></html>`;
  const text = `${first ? 'Hi ' + first : 'Hi there'},\n\nYou started checking out at Master Cove but didn't get to finish. We saved your cart:\n\n` +
    items.map((i) => `- ${i.name}${i.sub ? ' (' + i.sub + ')' : ''} — Qty ${Number(i.qty) || 1} · ${money(i.price)}`).join('\n') +
    `\n\nCart total: ${money(total)}\n${delivery} 30-day returns on most items.\n\nComplete your order: ${restore}\n\nQuestions? Reply to this email or call (347) 206-0372.\n\nMaster Cove LLC · Brooklyn, NY\nUnsubscribe: ${stop}\n`;
  return { subject, html, text, stop };
}

async function mark(id, status) {
  await supabase.from('checkout_leads').update({ reminder_status: status, reminded_at: status === 'sent' || status === 'preview' ? new Date().toISOString() : null }).eq('id', id);
}

// Match checkouts to orders (any payment path): orders.id is the order time in epoch milliseconds.
// Closes checkouts whose shopper went on to order, and counts orders that came after a reminder as won back.
async function matchOrders(now) {
  const { data: open } = await supabase.from('checkout_leads').select('id,email,created_at,reminded_at,reminder_status')
    .is('order_number', null).gt('created_at', new Date(now - 14 * 24 * HOUR).toISOString()).limit(500);
  for (const l of open || []) {
    const { data: ord } = await supabase.from('orders').select('id,order_number,revenue').ilike('email', l.email)
      .gt('id', new Date(l.created_at).getTime()).order('id', { ascending: true }).limit(1);
    if (!ord || !ord.length) continue;
    const o = ord[0];
    const won = l.reminder_status === 'sent' && l.reminded_at && Number(o.id) > new Date(l.reminded_at).getTime();
    await supabase.from('checkout_leads').update(won
      ? { order_number: o.order_number, recovered_at: new Date(Number(o.id)).toISOString(), recovered_value: Number(o.revenue) || 0 }
      : { order_number: o.order_number }).eq('id', l.id);
  }
}

exports.handler = async function () {
  const now = Date.now();
  try { await matchOrders(now); } catch (e) { console.error('Order match error:', e.message); }
  const { data: due, error } = await supabase.from('checkout_leads').select('*')
    .is('reminded_at', null).is('order_number', null).is('reminder_status', null)
    .lt('updated_at', new Date(now - WAIT_HOURS * HOUR).toISOString())
    .gt('updated_at', new Date(now - GIVE_UP_HOURS * HOUR).toISOString())
    .order('updated_at', { ascending: true }).limit(25);
  if (error) { console.error('Load error:', error.message); return { statusCode: 500 }; }

  let sent = 0;
  const doneEmails = new Set();
  for (const lead of due || []) {
    const email = String(lead.email || '').toLowerCase();
    try {
      if (doneEmails.has(email)) { await mark(lead.id, 'skipped:duplicate'); continue; }
      // Opted out of emails?
      const { data: sub } = await supabase.from('subscribers').select('unsubscribed_at').eq('email', email).limit(1);
      if (sub && sub.length && sub[0].unsubscribed_at) { await mark(lead.id, 'skipped:optout'); continue; }
      // Ordered since this checkout started (another checkout of theirs went through)?
      const { data: ordered } = await supabase.from('checkout_leads').select('id').eq('email', email).not('order_number', 'is', null).gt('updated_at', lead.created_at).limit(1);
      if (ordered && ordered.length) { await mark(lead.id, 'skipped:ordered'); continue; }
      // At most one reminder per shopper per 7 days
      const { data: recent } = await supabase.from('checkout_leads').select('id').eq('email', email).in('reminder_status', ['sent', 'preview']).gt('reminded_at', new Date(now - 7 * 24 * HOUR).toISOString()).limit(1);
      if (recent && recent.length) { await mark(lead.id, 'skipped:recent'); continue; }
      // Only pieces that are still for sale
      const items = (Array.isArray(lead.items) ? lead.items : []);
      const { data: live } = await supabase.from('products').select('id,name,status,slug').in('id', items.map((i) => i.id));
      const liveMap = new Map((live || []).filter((p) => p.status === 'active').map((p) => [String(p.id), p]));
      const keep = items.filter((i) => liveMap.has(String(i.id))).map((i) => ({ ...i, name: liveMap.get(String(i.id)).name, slug: liveMap.get(String(i.id)).slug }));
      if (!keep.length) { await mark(lead.id, 'skipped:unavailable'); continue; }

      const msg = buildEmail(lead, keep);
      if (MODE === 'live') {
        await resend.emails.send({ from: FROM, to: email, bcc: STORE_INBOX, reply_to: REPLY_TO, subject: msg.subject, html: msg.html, text: msg.text,
          headers: { 'List-Unsubscribe': `<${msg.stop}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
        await mark(lead.id, 'sent');
      } else {
        await resend.emails.send({ from: FROM, to: STORE_INBOX, reply_to: REPLY_TO, subject: `[Preview — would go to ${email}] ${msg.subject}`, html: msg.html, text: msg.text });
        await mark(lead.id, 'preview');
      }
      doneEmails.add(email);
      sent++;
    } catch (e) {
      console.error('Reminder failed for lead', lead.id, e.message);
      await supabase.from('checkout_leads').update({ reminder_status: 'failed' }).eq('id', lead.id);
    }
  }
  console.log(`checkout-reminders: ${sent} ${MODE === 'live' ? 'sent' : 'previews'} of ${(due || []).length} due`);
  return { statusCode: 200, body: JSON.stringify({ sent, mode: MODE }) };
};
