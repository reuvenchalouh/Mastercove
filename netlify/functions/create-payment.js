const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const { createClient } = require('@supabase/supabase-js');
const { Resend } = require('resend');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);
const resend = new Resend(process.env.RESEND_API_KEY);

// Clean a phone number into (347) 206-0372 format. Returns '' if it isn't a valid US number.
function formatPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  if (d.length !== 10) return '';
  return '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6);
}

// ---------------------------------------------------------------------------
// SERVER-SIDE PRICING
// Never trust prices sent from the browser. Look every item up in Supabase
// and work out the real subtotal, shipping, tax and total here.
// Mirrors the rules used on the site:
//   - size-mode products: price of the chosen top size (or base price)
//   - finish-mode products: price of the chosen size inside the finish (or base price)
//   - shipping: the highest shipping_cost of any item in the cart
//   - tax: 8.875% of subtotal + shipping/delivery for New York orders only (NY taxes delivery charges)
// ---------------------------------------------------------------------------
const NY_TAX_RATE = 0.08875;
const NY_STATE_NAMES = ['NY', 'NEW YORK'];

// ---------------------------------------------------------------------------
// DELIVERY UPGRADES (Alpine / Origins by Alpine products only)
// Alpine offers Room of Choice ($100) and White Glove ($200) on its own site;
// we charge 20% more. The fee is added to shipping (not discounted, not taxed),
// and the order notes say which service to pick when ordering from Alpine.
// ---------------------------------------------------------------------------
const DELIVERY_OPTIONS = {
  standard:   { label: 'Standard Delivery', price: 0,      alpine: '' },
  room:       { label: 'Room of Choice',    price: 119.99, alpine: 'Room of Choice ($100)' },
  whiteglove: { label: 'White Glove',       price: 239.99, alpine: 'White Glove ($200)' }
};
const DELIVERY_BRANDS = /alpine|origins/i;
// Reminder saved in the order notes (and the owner email) whenever the cart has an
// Alpine / Origins piece, so the dealer discount code is used when placing the order.
const SUPPLIER_CODE_NOTE = 'ALPINE / ORIGINS ORDER: enter discount code MASTERCOVE15 at checkout on alpinefurniture.net or originsbyalpine.com.';
function deliveryNote(key) {
  const d = DELIVERY_OPTIONS[key];
  if (!d || !d.price) return '';
  return 'DELIVERY UPGRADE: ' + d.label + ' (customer paid $' + d.price.toFixed(2) + '). When ordering on alpinefurniture.net, choose "' + d.alpine + '" as the shipping method.';
}

function norm(s) { return String(s || '').trim().toLowerCase(); }
function toCents(n) { return Math.round((Number(n) || 0) * 100); }

// Supplier link for the exact option the customer bought (finish / fabric / size),
// so the "Buy from Supplier" button in your order email opens the right variant.
// Falls back to the product's main supplier link.
function findVariantLink(p, item) {
  const pick = (arr, name) => (Array.isArray(arr) ? arr : []).find(x => x && typeof x === 'object' && norm(x.name) === norm(name));
  const only = arr => (Array.isArray(arr) && arr.length === 1) ? arr[0] : null;
  if (p.variant_mode === 'size' && Array.isArray(p.top_sizes) && p.top_sizes.length) {
    const sz = pick(p.top_sizes, item.size);
    if (!sz) return '';
    const f = pick(sz.finishes, item.finish) || only(sz.finishes);
    const fab = f ? pick(f.fabrics, item.fabric) : null;
    return (fab && fab.link) || (f && f.link) || sz.link || '';
  }
  const f = pick(p.finishes, item.finish) || only(p.finishes);
  if (!f) return '';
  const s = pick(f.sizes, item.size);
  const fab = pick(f.fabrics, item.fabric);
  return (s && s.link) || (fab && fab.link) || f.link || '';
}

// The exact SKU for the chosen size / finish / fabric (most specific wins).
function findVariantSku(p, item) {
  const pick = (arr, name) => (Array.isArray(arr) ? arr : []).find(x => x && typeof x === 'object' && norm(x.name) === norm(name));
  const only = arr => (Array.isArray(arr) && arr.length === 1) ? arr[0] : null;
  if (p.variant_mode === 'size' && Array.isArray(p.top_sizes) && p.top_sizes.length) {
    const sz = pick(p.top_sizes, item.size);
    if (!sz) return '';
    const f = pick(sz.finishes, item.finish) || only(sz.finishes);
    const fab = f ? pick(f.fabrics, item.fabric) : null;
    return String((fab && fab.sku) || (f && f.sku) || sz.sku || '').trim();
  }
  const f = pick(p.finishes, item.finish) || only(p.finishes);
  if (!f) return '';
  const s = pick(f.sizes, item.size);
  const fab = pick(f.fabrics, item.fabric);
  return String((fab && fab.sku) || (s && s.sku) || f.sku || '').trim();
}

function findUnitPrice(p, item) {
  const base = Number(p.price) || 0;
  const wantSize = norm(item.size);
  const topSizes = Array.isArray(p.top_sizes) ? p.top_sizes : [];

  if (p.variant_mode === 'size' && topSizes.length) {
    const sz = topSizes.find(s => String(s.name || '') === String(item.size || ''))
            || topSizes.find(s => norm(s.name) === wantSize);
    if (!sz) return null; // size-mode product must have a real size chosen
    // A finish inside the size can carry its own price (e.g. Lippa colors)
    const fins = Array.isArray(sz.finishes) ? sz.finishes.filter(f => f && typeof f === 'object') : [];
    const fin = fins.find(f => norm(f.name) === norm(item.finish)) || (fins.length === 1 ? fins[0] : null);
    // A fabric color inside the finish can carry its own price (e.g. Keynote colors)
    const fabs = fin && Array.isArray(fin.fabrics) ? fin.fabrics.filter(b => b && typeof b === 'object') : [];
    const fab = item.fabric ? fabs.find(b => norm(b.name) === norm(item.fabric)) : null;
    if (fab && Number(fab.price) > 0) return Number(fab.price);
    if (fin && Number(fin.price) > 0) return Number(fin.price);
    return Number(sz.price) > 0 ? Number(sz.price) : base;
  }

  const finishes = (Array.isArray(p.finishes) ? p.finishes : []).filter(f => f && typeof f === 'object');
  // Finish-first products: a fabric color can carry its own price
  if (item.fabric) {
    const fin = finishes.find(f => norm(f.name) === norm(item.finish)) || (finishes.length === 1 ? finishes[0] : null);
    const fab = fin && Array.isArray(fin.fabrics) ? fin.fabrics.find(b => b && norm(b.name) === norm(item.fabric)) : null;
    if (fab && Number(fab.price) > 0) return Number(fab.price);
  }
  // A finish can carry its own price (finish-first products)
  const chosenFin = finishes.find(f => norm(f.name) === norm(item.finish)) || (finishes.length === 1 ? finishes[0] : null);
  const finBase = (chosenFin && Number(chosenFin.price) > 0) ? Number(chosenFin.price) : base;
  if (!wantSize) return finBase;
  const anySizes = finishes.some(f => Array.isArray(f.sizes) && f.sizes.length);
  if (!anySizes) return finBase;

  const wantFinish = norm(item.finish);
  const finishName = f => norm(f.name) || 'default';
  const ordered = finishes.filter(f => finishName(f) === (wantFinish || 'default'))
    .concat(finishes.filter(f => finishName(f) !== (wantFinish || 'default')));
  for (const f of ordered) {
    const sz = (f.sizes || []).find(s => String(s.name || '') === String(item.size || ''))
            || (f.sizes || []).find(s => norm(s.name) === wantSize);
    if (sz) return Number(sz.price) > 0 ? Number(sz.price) : finBase;
  }
  return null; // size doesn't exist on this product
}

// ---------------------------------------------------------------------------
// PROMO CODES (percentage off the product subtotal; shipping is never discounted)
// Codes live in the Supabase table promo_codes and can only be read by the server.
// Tax is charged on the discounted subtotal plus shipping/delivery (NY taxes delivery charges, TB-ST-838).
// ---------------------------------------------------------------------------
function computeTotals(subCents, shipCents, state, percentOff) {
  const pct = Number(percentOff) || 0;
  const discountCents = pct > 0 ? Math.round(subCents * pct / 100) : 0;
  const taxable = subCents - discountCents + shipCents;
  const isNY = NY_STATE_NAMES.indexOf(String(state || '').trim().toUpperCase()) >= 0;
  const taxCents = isNY ? Math.round(taxable * NY_TAX_RATE) : 0;
  return { discountCents, taxCents, totalCents: subCents - discountCents + shipCents + taxCents };
}

function todayNY() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); // YYYY-MM-DD
}

async function lookupPromo(rawCode, subCents) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return null;
  if (code.length > 40) return { error: "That promo code isn't valid." };
  const { data, error } = await supabase.from('promo_codes').select('*').eq('code', code).maybeSingle();
  if (error || !data || !data.active) return { error: "That promo code isn't valid." };
  if (data.expires_at && todayNY() > String(data.expires_at)) return { error: 'That promo code has expired.' };
  const minCents = toCents(data.min_order);
  if (subCents < minCents) {
    return { error: 'This code requires a minimum order of $' + (minCents / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + '.' };
  }
  return { code, percent: Number(data.percent_off), minOrder: Number(data.min_order) };
}

async function priceCart(supabase, items, state) {
  if (!Array.isArray(items) || !items.length) return { error: 'Your cart is empty.' };
  if (items.length > 50) return { error: 'Too many items in cart.' };

  const ids = [...new Set(items.map(i => i && i.id).filter(id => id !== undefined && id !== null))];
  const { data: products, error } = await supabase
    .from('products')
    .select('id,name,slug,brand,price,shipping_cost,status,finishes,top_sizes,variant_mode,supplier_link')
    .in('id', ids);
  if (error) return { error: 'Could not verify prices. Please try again.' };

  const byId = {};
  (products || []).forEach(p => { byId[String(p.id)] = p; });

  let subCents = 0, shipCents = 0, deliveryEligible = false;
  const verifiedItems = [];
  const updatedItems = [];

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx] || {};
    const p = byId[String(item.id)];
    const label = (p && p.name) || item.name || 'An item';
    if (!p || p.status !== 'active') {
      return { error: label + ' is no longer available. Please remove it from your cart.' };
    }
    const qty = parseInt(item.qty || item.quantity || 1, 10);
    if (!(qty >= 1 && qty <= 50)) return { error: 'Invalid quantity for ' + label + '.' };

    const unit = findUnitPrice(p, item);
    if (unit === null || unit <= 0) {
      return { error: label + ' — that option is no longer available. Please remove it and add it again.' };
    }
    const shipping = Number(p.shipping_cost) || 0;
    if (DELIVERY_BRANDS.test(String(p.brand || ''))) deliveryEligible = true;

    subCents += toCents(unit) * qty;
    shipCents = Math.max(shipCents, toCents(shipping));

    if (toCents(item.price) !== toCents(unit) || toCents(item.shipping) !== toCents(shipping)) {
      updatedItems.push({ index: idx, price: unit, shipping: shipping });
    }

    verifiedItems.push({
      id: p.id,
      name: p.name,
      finish: String(item.finish || ''),
      fabric: String(item.fabric || ''),
      size: String(item.size || ''),
      qty: qty,
      price: unit,
      sku: findVariantSku(p, item),
      slug: p.slug || '',
      supplierLink: findVariantLink(p, item) || p.supplier_link || ''
    });
  }

  const totals = computeTotals(subCents, shipCents, state, 0);
  return Object.assign({ subCents, shipCents, deliveryEligible, verifiedItems, updatedItems }, totals);
}
// ---------------------------------------------------------------------------


exports.handler = async function(event) {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' };

  try {
    const body = JSON.parse(event.body);
    const { paymentMethodId, currency, email, name, address, city, state, zip, idempotencyKey } = body;
    const phone = formatPhone(body.phone);
    if (!paymentMethodId) return { statusCode: 400, body: JSON.stringify({ error: 'Invalid payment details.' }) };

    // Work out the real total from Supabase — ignore any price the browser sent.
    const priced = await priceCart(supabase, body.items, state);
    if (priced.error) return { statusCode: 400, body: JSON.stringify({ error: priced.error }) };

    // Delivery upgrade (Room of Choice / White Glove) — only for Alpine items
    const delivery = DELIVERY_OPTIONS[body.delivery] ? body.delivery : 'standard';
    if (delivery !== 'standard' && !priced.deliveryEligible) {
      return { statusCode: 400, body: JSON.stringify({ error: 'That delivery option is not available for the items in your cart. Your total has been updated, please review it and press Pay again.', deliveryInvalid: true }) };
    }
    if (delivery !== 'standard') {
      priced.shipCents += toCents(DELIVERY_OPTIONS[delivery].price);
      Object.assign(priced, computeTotals(priced.subCents, priced.shipCents, state, 0));
    }
    const deliveryText = [(priced && priced.deliveryEligible) ? SUPPLIER_CODE_NOTE : '', deliveryNote(delivery)].filter(Boolean).join('\n');

    // Promo code: re-checked here so an expired/invalid/tampered code can never be charged
    let promo = null;
    if (body.promoCode) {
      promo = await lookupPromo(body.promoCode, priced.subCents);
      if (promo && promo.error) {
        return { statusCode: 400, body: JSON.stringify({ error: promo.error, promoInvalid: true }) };
      }
      if (promo) Object.assign(priced, computeTotals(priced.subCents, priced.shipCents, state, promo.percent));
    }

    const clientAmount = Math.round(Number(body.amount) || 0);
    if (priced.updatedItems.length || Math.abs(clientAmount - priced.totalCents) > 1) {
      // Cart shows a different price than the real one (price changed, or the page was tampered with).
      // Don't charge — send back the correct prices so the customer sees the real total first.
      return { statusCode: 400, body: JSON.stringify({
        error: 'Some prices in your cart were out of date. Your total has been updated — please review it and press Pay again.',
        updatedItems: priced.updatedItems
      }) };
    }

    const amount = priced.totalCents;
    const items = priced.verifiedItems;
    if (amount < 50) return { statusCode: 400, body: JSON.stringify({ error: 'Invalid payment details.' }) };

    const paymentIntent = await stripe.paymentIntents.create({
      amount, currency: currency || 'usd',
      payment_method: paymentMethodId,
      confirmation_method: 'manual',
      confirm: true,
      receipt_email: email,
      description: 'Master Cove Order',
      shipping: { name, phone: phone || undefined, address: { line1: address, city, state, postal_code: zip, country: 'US' } },
      metadata: { customer_name: name, customer_email: email, customer_phone: phone, verified_subtotal_cents: String(priced.subCents), verified_shipping_cents: String(priced.shipCents), verified_tax_cents: String(priced.taxCents), promo_code: promo ? promo.code : '', delivery_option: delivery, promo_percent: promo ? String(promo.percent) : '', discount_cents: String(priced.discountCents || 0) },
      return_url: 'https://mastercove.com/order-confirmed.html'
    }, idempotencyKey ? { idempotencyKey: idempotencyKey } : undefined);

    if (paymentIntent.status === 'requires_action') {
      return { statusCode: 200, body: JSON.stringify({ requiresAction: true, clientSecret: paymentIntent.client_secret, orderId: paymentIntent.id }) };
    }

    if (paymentIntent.status === 'succeeded') {
      const fullAddress = address + ', ' + city + ', ' + state + ' ' + zip;
      const revenue = (Math.round(amount) / 100).toFixed(2);

      // Idempotency at the DB level too: if a retried request already saved
      // this same payment, don't insert a second order row.
      const { data: existing } = await supabase.from('orders').select('order_number').eq('stripe_id', paymentIntent.id).limit(1);
      let orderNumber;
      if (existing && existing.length) {
        orderNumber = existing[0].order_number;
      } else {
        const promoText = promo ? (promo.code + ' (' + promo.percent + '% off, -$' + (priced.discountCents / 100).toFixed(2) + ')') : '';
        orderNumber = await saveOrder({ email, name, phone, address, city, state, zip, items, amount, stripeId: paymentIntent.id, promoText, deliveryText });
        if (promo) { try { await supabase.rpc('increment_promo_use', { c: promo.code }); } catch (e) { console.error('Promo count error:', e.message); } }
        // Notify YOU (the store owner) of the new order
        await sendOwnerNotification({ orderNumber, customerName: name, customerEmail: email, customerPhone: phone, items, address: fullAddress, revenue, promoText, deliveryText });
      }

      return { statusCode: 200, body: JSON.stringify({ success: true, orderId: paymentIntent.id, orderNumber }) };
    }

    return { statusCode: 400, body: JSON.stringify({ error: 'Payment could not be processed.' }) };
  } catch (err) {
    console.error('Stripe error:', err.message);
    return { statusCode: 400, body: JSON.stringify({ error: err.message || 'Payment failed.' }) };
  }
};

async function sendOwnerNotification({ orderNumber, customerName, customerEmail, customerPhone, items, address, revenue, promoText, deliveryText }) {
  try {
    // Build item rows with qty and supplier link
    const itemRows = (items || []).map(function(i) {
      var variantParts = []; if (i.size) variantParts.push(i.size); if (i.finish) variantParts.push(i.finish); if (i.fabric) variantParts.push(i.fabric); var label = i.name + (variantParts.length ? ' (' + variantParts.join(' / ') + ')' : '') + (i.sku ? '<br><span style="color:#555;font-size:12px;">SKU: ' + i.sku + '</span>' : '');
      var qty = i.qty || i.quantity || 1;
      var supplierLink = i.supplierLink || i.link || '';
      var linkHtml = supplierLink
        ? '<a href="' + supplierLink + '" style="background:#6B4C35;color:#fff;padding:3px 10px;border-radius:2px;text-decoration:none;font-size:12px;white-space:nowrap;">Buy from Supplier →</a>'
        : '<span style="color:#aaa;font-size:12px;">No link saved</span>';
      return '<tr>'
        + '<td style="padding:8px 0;color:#888;font-size:13px;border-bottom:1px solid #eee;vertical-align:top;">' + label + '</td>'
        + '<td style="padding:8px 0;font-size:13px;border-bottom:1px solid #eee;text-align:center;vertical-align:top;">x' + qty + '</td>'
        + '<td style="padding:8px 0;font-size:13px;border-bottom:1px solid #eee;vertical-align:top;">' + linkHtml + '</td>'
        + '</tr>';
    }).join('');

    await resend.emails.send({
      from: 'New Order <orders@mastercove.com>',
      reply_to: 'mastercovestore@gmail.com',
      to: 'mastercovestore@gmail.com',
      subject: '🛋️ New Order ' + orderNumber + ' — $' + revenue,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:580px;margin:0 auto;padding:24px;background:#f9f9f9;border-radius:6px;">
          <h2 style="color:#1C1A17;font-family:Georgia,serif;font-weight:400;">New Order Received!</h2>
          <table style="width:100%;border-collapse:collapse;margin-top:16px;">
            <tr><td style="padding:8px 0;color:#888;font-size:13px;border-bottom:1px solid #eee;width:30%;">Order #</td><td colspan="2" style="padding:8px 0;font-weight:600;font-size:13px;border-bottom:1px solid #eee;">${orderNumber}</td></tr>
            <tr><td style="padding:8px 0;color:#888;font-size:13px;border-bottom:1px solid #eee;">Customer</td><td colspan="2" style="padding:8px 0;font-size:13px;border-bottom:1px solid #eee;">${customerName} (${customerEmail})</td></tr>
            <tr><td style="padding:8px 0;color:#888;font-size:13px;border-bottom:1px solid #eee;">Phone</td><td colspan="2" style="padding:8px 0;font-size:13px;border-bottom:1px solid #eee;">${customerPhone || 'Not provided'}</td></tr>
            <tr><td style="padding:8px 0;color:#888;font-size:13px;border-bottom:1px solid #eee;">Ship To</td><td colspan="2" style="padding:8px 0;font-size:13px;border-bottom:1px solid #eee;">${address}</td></tr>
            ${deliveryText ? `<tr><td style="padding:8px 0;color:#888;font-size:13px;border-bottom:1px solid #eee;">Order notes</td><td colspan="2" style="padding:8px 0;font-size:13px;font-weight:700;color:#b5432a;border-bottom:1px solid #eee;">${String(deliveryText).replace(/\n/g, '<br>')}</td></tr>` : ''}
            ${promoText ? `<tr><td style="padding:8px 0;color:#888;font-size:13px;border-bottom:1px solid #eee;">Promo</td><td colspan="2" style="padding:8px 0;font-size:13px;border-bottom:1px solid #eee;">${promoText}</td></tr>` : ''}
            <tr><td style="padding:8px 0;color:#888;font-size:13px;border-bottom:1px solid #eee;">Total</td><td colspan="2" style="padding:8px 0;font-weight:700;font-size:15px;color:#6B4C35;border-bottom:1px solid #eee;">$${revenue}</td></tr>
          </table>
          <div style="margin-top:20px;">
            <div style="font-size:11px;color:#aaa;letter-spacing:0.08em;text-transform:uppercase;margin-bottom:8px;">Items to Order</div>
            <table style="width:100%;border-collapse:collapse;">
              <thead>
                <tr>
                  <th style="text-align:left;font-size:11px;color:#aaa;padding:4px 0;border-bottom:1px solid #eee;">Product</th>
                  <th style="text-align:center;font-size:11px;color:#aaa;padding:4px 0;border-bottom:1px solid #eee;">Qty</th>
                  <th style="text-align:left;font-size:11px;color:#aaa;padding:4px 0;border-bottom:1px solid #eee;">Supplier</th>
                </tr>
              </thead>
              <tbody>${itemRows}</tbody>
            </table>
          </div>
          <div style="margin-top:24px;">
            <a href="https://mastercove.com/admin.html" style="background:#1C1A17;color:#fff;padding:11px 22px;border-radius:2px;text-decoration:none;font-size:13px;">View in Admin →</a>
          </div>
        </div>
      `
    });
    console.log('Owner notification sent');
  } catch (e) {
    console.error('Owner email error:', e.message);
  }
}

// Random, non-sequential order numbers (e.g. MC-482917) so customers can't tell
// how many orders the store has had. Checks the database to avoid duplicates.
async function generateOrderNumber() {
  const crypto = require('crypto');
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = 'MC-' + String(crypto.randomInt(100000, 1000000));
    const { data, error } = await supabase.from('orders').select('id').eq('order_number', candidate).limit(1);
    if (!error && (!data || !data.length)) return candidate;
  }
  // Extremely unlikely fallback: longer number
  return 'MC-' + String(crypto.randomInt(10000000, 100000000));
}

async function saveOrder({ email, name, phone, address, city, state, zip, items, amount, stripeId, promoText, deliveryText }) {
  try {
    const orderNumber = await generateOrderNumber();
    const productNames = (items || []).map(i => {
      var qty = i.qty || i.quantity || 1;
      return i.name + (qty > 1 ? ' x' + qty : '');
    }).join(', ');
    const revenue = Math.round(amount) / 100;
    const now = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }); // New York time, like the rest of the store

    await supabase.from('orders').insert({
      id: Date.now(),
      order_number: orderNumber,
      customer: name,
      email: email,
      address: address + ', ' + city + ', ' + state + ' ' + zip,
      product: productNames,
      product_ids: (items || []).map(i => i.id).filter(id => id !== undefined && id !== null),
      variant: (function(){ var f=items&&items[0]; if(!f)return ''; var vp=[]; if(f.finish)vp.push(f.finish); if(f.fabric)vp.push(f.fabric); return vp.join(' / '); })(),
      revenue: revenue,
      cost: 0,
      link: (items && items[0] && items[0].supplierLink) ? items[0].supplierLink : '',
      items: (items || []).map(i => ({
        product_id: i.id, name: i.name || '', slug: i.slug || '', qty: i.qty || i.quantity || 1,
        size: i.size || '', finish: i.finish || '', fabric: i.fabric || '', sku: i.sku || '',
        link: i.supplierLink || '', price: Number(i.price) || 0
      })),
      phone: phone || '',
      notes: [deliveryText || '', promoText ? ('Promo: ' + promoText) : ''].filter(Boolean).join('\n'),
      status: 'new',
      timestamps: {},
      stripe_id: stripeId,
      supplier_order_num: '',
      tracking_number: '',
      proof_photos: [],
      created_at: now
    });

    console.log('Order saved to Supabase:', orderNumber);
    return orderNumber;
  } catch (e) {
    console.error('Supabase save error:', e.message);
    return 'MC-????';
  }
}
