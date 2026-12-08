// Fills in each product page on the server, before it is sent.
// Customers see exactly the same page as before. The difference is for Google, ChatGPT,
// and link previews (Instagram, Pinterest, Facebook, iMessage), which read the page
// without running its JavaScript: they now get the real product name, description,
// photo, price and stock status instead of "Product — Master Cove" and "Loading...".
// If anything goes wrong (database slow, etc.) the normal page is sent unchanged.

import { CAT_SLUG } from './lib/category-pages.js';
// Breadcrumb link to the product's category page (mastercove.com/shop/...)
const catHref = (c) => (CAT_SLUG[c] ? `/shop/${CAT_SLUG[c]}` : (c ? `/?cat=${encodeURIComponent(c)}` : '/'));
const SB = 'https://slaffkwfwmudvernzjua.supabase.co/rest/v1/products';
const KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InNsYWZma3dmd211ZHZlcm56anVhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzYwMzU4MDksImV4cCI6MjA5MTYxMTgwOX0.BEz8_GNKPTQB90LJBJTZFyJYFF-9ypdfbEsLAfEESqY';
const SITE = 'https://mastercove.com';
const CAT_LABELS = { dresser: 'Dressers', chest: 'Chests', sideboard: 'Sideboards', tv: 'TV Consoles', coffeetable: 'Coffee Tables', diningtable: 'Dining Tables', sidetable: 'Side Tables', nightstand: 'Nightstands', shoe: 'Shoe Storage', bookcase: 'Bookcases', desk: 'Desks', chair: 'Chairs', accentchair: 'Accent Chairs', sofa: 'Sofas', sectional: 'Sectionals', armchair: 'Lounge & Armchairs', bar: 'Bars', bed: 'Beds', bench: 'Benches', ottoman: 'Ottomans', vanity: 'Vanities', outdoor: 'Outdoor Furniture', island: 'Kitchen Islands', wardrobe: 'Wardrobes', crib: 'Cribs & Bassinets', kidsdresser: 'Kids Dressers & Changing Tables', kidsstorage: 'Kids Bookcases & Storage', kidsbed: 'Kids Beds', kidsdesk: 'Kids Desks & Play Tables', glider: 'Gliders & Rockers' };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const objs = (a) => (Array.isArray(a) ? a : []).filter((x) => x && typeof x === 'object');
const num = (x) => (Number(x) > 0 ? Number(x) : 0);
const pick = (a) => a.find((x) => !x.outOfStock) || a[0];

// Same rules as the product page / Google feed: first available option's price
function landingPrice(p) {
  const ts = objs(p.top_sizes);
  if (p.variant_mode === 'size' && ts.length) {
    const sz = pick(ts); const f = pick(objs(sz.finishes)); const b = f ? pick(objs(f.fabrics)) : null;
    return num(b && b.price) || num(f && f.price) || num(sz.price) || num(p.price);
  }
  const fins = objs(p.finishes);
  if (fins.length) {
    const f = pick(fins); const b = pick(objs(f.fabrics)); const s = pick(objs(f.sizes));
    return num(b && b.price) || num(s && s.price) || num(f.price) || num(p.price);
  }
  return num(p.price);
}

function inStock(p) {
  const ts = objs(p.top_sizes);
  const lists = p.variant_mode === 'size' && ts.length ? ts : [{ outOfStock: false, finishes: p.finishes || [] }];
  for (const l of lists) {
    if (l.outOfStock === true) continue;
    const fins = objs(l.finishes);
    if (!fins.length) return true;
    for (const f of fins) {
      if (f.outOfStock) continue;
      const fabs = objs(f.fabrics);
      if (!fabs.length || fabs.some((b) => !b.outOfStock)) return true;
    }
  }
  return false;
}


function backorderDate(p) {
  const ts = objs(p.top_sizes);
  const lists = p.variant_mode === 'size' && ts.length ? ts : [{ finishes: p.finishes || [] }];
  const leaves = [];
  for (const l of lists) { if (l.outOfStock === true) continue; for (const f of objs(l.finishes)) {
    if (f.outOfStock) continue; const fabs = objs(f.fabrics).filter((b) => !b.outOfStock);
    if (fabs.length) leaves.push(...fabs); else leaves.push(f); } }
  if (!leaves.length || leaves.some((x) => !x.bo)) return null;
  return leaves.map((x) => String(x.bo)).sort()[0];
}

function mainImage(p) {
  if (p.img) return p.img;
  const ts = objs(p.top_sizes);
  const lists = p.variant_mode === 'size' && ts.length ? ts : [{ finishes: p.finishes || [] }];
  for (const l of lists) for (const f of objs(l.finishes)) {
    if (f.photos && f.photos[0]) return f.photos[0];
    for (const b of objs(f.fabrics)) if (b.photos && b.photos[0]) return b.photos[0];
  }
  return '';
}

// Photos of the option the page opens on (same choice as the page's own script), up to 10,
// with a short label for alt text ("The Flynn Bed in Walnut")
function gallery(p) {
  const ts = objs(p.top_sizes);
  let photos = [], label = '';
  const fromFinish = (f) => {
    if (!f) return;
    const fabs = objs(f.fabrics);
    const b = fabs.length ? pick(fabs) : null;
    if (b && Array.isArray(b.photos) && b.photos.length) { photos = b.photos; label = b.n || b.name || ''; }
    else if (Array.isArray(f.photos) && f.photos.length) { photos = f.photos; label = f.n || f.name || ''; }
  };
  if (p.variant_mode === 'size' && ts.length) fromFinish(pick(objs(pick(ts).finishes)));
  else { const fins = objs(p.finishes); if (fins.length) fromFinish(pick(fins)); }
  if (!photos.length && p.img) photos = [p.img];
  if (/^fabric only$/i.test(label)) label = '';
  return { photos: photos.filter(Boolean).slice(0, 10), label };
}

function firstDelivery(p) {
  const ts = objs(p.top_sizes);
  const lists = p.variant_mode === 'size' && ts.length ? ts : [{ finishes: p.finishes || [] }];
  for (const l of lists) for (const f of objs(l.finishes)) {
    if (f.outOfStock) continue;
    for (const b of objs(f.fabrics)) if (!b.outOfStock && b.delivery) return b.delivery;
    if (f.delivery) return f.delivery;
  }
  return null;
}

const money = (n) => '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function getProduct(slug, id) {
  const q = slug ? 'slug=eq.' + encodeURIComponent(slug) : 'id=eq.' + encodeURIComponent(id);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2500);
  try {
    const r = await fetch(`${SB}?${q}&select=id,name,slug,status,cat,price,description,tagline,features,img,finishes,top_sizes,variant_mode,collection,rating,review_count,shipping_cost,dims,created_at&limit=1`, {
      headers: { apikey: KEY, Authorization: 'Bearer ' + KEY }, signal: ctrl.signal
    });
    if (!r.ok) throw new Error('db ' + r.status);
    const rows = await r.json();
    return { found: true, row: rows[0] || null };
  } finally { clearTimeout(t); }
}

// "Complete the Collection" and "You May Also Like" rows, built into the page as real links so
// Google can follow them from one product to the next. You May Also Like = pieces in the same
// category added just before and just after this one, so every product is linked from its neighbors.
const ROW_FIELDS = 'id,name,slug,cat,price,img,finishes,top_sizes,variant_mode';
async function getRows(p) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1500);
  const get = (q) => fetch(`${SB}?status=eq.active&id=neq.${encodeURIComponent(p.id)}&${q}&select=${ROW_FIELDS}`, { headers: { apikey: KEY, Authorization: 'Bearer ' + KEY }, signal: ctrl.signal })
    .then((r) => (r.ok ? r.json() : [])).catch(() => []);
  try {
    const ct = Number(p.created_at) || 0;
    const cat = 'cat=eq.' + encodeURIComponent(p.cat || '');
    const [coll, before, after] = await Promise.all([
      p.collection && String(p.collection).trim() ? get('collection=eq.' + encodeURIComponent(String(p.collection).trim()) + '&order=price.desc&limit=24') : Promise.resolve([]),
      p.cat ? get(`${cat}&created_at=lt.${ct}&order=created_at.desc&limit=12`) : Promise.resolve([]),
      p.cat ? get(`${cat}&created_at=gt.${ct}&order=created_at.asc&limit=12`) : Promise.resolve([])
    ]);
    // Alternate newer / older neighbors, 12 in all
    const rel = [];
    for (let i = 0; rel.length < 12 && (i < before.length || i < after.length); i++) {
      if (i < after.length) rel.push(after[i]);
      if (rel.length < 12 && i < before.length) rel.push(before[i]);
    }
    return { coll: Array.isArray(coll) ? coll : [], rel };
  } finally { clearTimeout(t); }
}
const rowUrl = (rp) => (rp.slug ? `/products/${encodeURIComponent(rp.slug)}` : `/product-detail.html?id=${encodeURIComponent(rp.id)}`);
function rowCard(rp, img, priceText, button) {
  return `<a class="rel-card" href="${esc(rowUrl(rp))}" style="text-decoration:none;color:inherit;"><div class="rel-img">${img ? `<img src="${esc(img)}" alt="${esc(rp.name)}" loading="lazy" onerror="this.style.display='none'"/>` : ''}</div>` +
    `<div class="rel-info"><div class="rel-brand">${esc(CAT_LABELS[rp.cat] || '')}</div><div class="rel-name">${esc(rp.name)}</div>` +
    `<div class="rel-foot"><div class="rel-price">${priceText}</div>${button}</div></div></a>`;
}

// Replace one exact piece of the page; if it isn't there (page changed), skip quietly
const swap = (html, find, repl) => (html.includes(find) ? html.replace(find, () => repl) : html);

export default async (request, context) => {
  const url = new URL(request.url);
  const m = url.pathname.match(/^\/products\/([^\/?#]+)\/?$/);
  const slug = m ? decodeURIComponent(m[1]) : '';
  const id = url.searchParams.get('id') || '';
  if (!slug && !id) return; // nothing to fill in: send the normal page

  const res = await context.next();
  const type = res.headers.get('content-type') || '';
  if (res.status !== 200 || !type.includes('text/html')) return res;

  let html = await res.text();
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  headers.delete('etag');

  let result;
  try { result = await getProduct(slug, id); } catch (e) {
    return new Response(html, { status: 200, headers }); // database slow/down: normal page
  }
  const p = result.row;

  if (!p) {
    // Unknown or deleted product: a real "not found" so Google drops it
    html = swap(html, '<title>Product — Master Cove</title>', '<title>Product not found — Master Cove</title>\n<meta name="robots" content="noindex, nofollow"/>');
    return new Response(html, { status: 404, headers });
  }

  const name = String(p.name || '').trim();
  const title = `${name} — Master Cove`;
  // Size-based listings keep their description per size; use the one the page opens on (what customers see)
  const ts0 = objs(p.top_sizes);
  const sz0 = p.variant_mode === 'size' && ts0.length ? pick(ts0) : null;
  const rawDesc = String((sz0 && String(sz0.desc || '').trim()) ? sz0.desc : (p.description || ''));
  const rawFeat = String((sz0 && String(sz0.features || '').trim()) ? sz0.features : (p.features || ''));
  const descText = rawDesc.replace(/\s+/g, ' ').trim();
  const metaDesc = descText ? (descText.length > 155 ? descText.slice(0, 155).replace(/\s+\S*$/, '') + '…' : descText) : `Shop the ${name} at Master Cove. Quality furniture${Number(p.shipping_cost) > 0 ? ' with white-glove delivery' : ' with free shipping'}.`;
  const canonical = p.slug ? `${SITE}/products/${p.slug}` : `${SITE}/product-detail.html?id=${encodeURIComponent(p.id)}`;
  const img = mainImage(p);
  const price = landingPrice(p);
  const available = inStock(p);
  const cat = CAT_LABELS[p.cat] || 'Shop';

  // <head>: title, description, link-preview tags, canonical, Google product data
  html = swap(html, '<title>Product — Master Cove</title>', `<title>${esc(title)}</title>`);
  html = html.replace(/(<meta name="description" id="meta-desc" content=")[^"]*(")/, (_, a, b) => a + esc(metaDesc) + b);
  html = html.replace(/(<meta property="og:title" id="og-title" content=")[^"]*(")/, (_, a, b) => a + esc(title) + b);
  html = html.replace(/(<meta property="og:description" id="og-desc" content=")[^"]*(")/, (_, a, b) => a + esc(metaDesc) + b);
  html = html.replace(/(<link rel="canonical" id="canonical-link" href=")[^"]*(")/, (_, a, b) => a + esc(canonical) + b);
  const extra = [
    `<meta property="og:url" content="${esc(canonical)}"/>`,
    `<meta property="og:site_name" content="Master Cove"/>`,
    img ? `<meta property="og:image" content="${esc(img)}"/>` : '',
    img ? `<meta property="og:image:alt" content="${esc(name)}"/>` : '',
    price ? `<meta property="product:price:amount" content="${price.toFixed(2)}"/>` : '',
    price ? `<meta property="product:price:currency" content="USD"/>` : '',
    `<meta property="product:availability" content="${available ? 'in stock' : 'out of stock'}"/>`,
    `<meta name="twitter:card" content="summary_large_image"/>`,
    p.status !== 'active' ? `<meta name="robots" content="noindex, nofollow"/>` : ''
  ].filter(Boolean).join('\n');
  html = swap(html, '<meta property="og:type" content="product"/>', '<meta property="og:type" content="product"/>\n' + extra);

  const schema = {
    '@context': 'https://schema.org/', '@type': 'Product', name, description: metaDesc, sku: String(p.id),
    brand: { '@type': 'Brand', name: 'Master Cove' }, category: cat,
    offers: {
      '@type': 'Offer', url: canonical, priceCurrency: 'USD', price: price || undefined,
      availability: available ? (backorderDate(p) ? 'https://schema.org/BackOrder' : 'https://schema.org/InStock') : 'https://schema.org/OutOfStock',
      itemCondition: 'https://schema.org/NewCondition',
      hasMerchantReturnPolicy: {
        '@type': 'MerchantReturnPolicy', applicableCountry: 'US',
        returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow', merchantReturnDays: 30,
        returnMethod: 'https://schema.org/ReturnByMail', returnFees: 'https://schema.org/ReturnFeesCustomerResponsibility',
        restockingFeePercentage: 20
      },
      shippingDetails: {
        '@type': 'OfferShippingDetails',
        shippingRate: { '@type': 'MonetaryAmount', value: Number(p.shipping_cost) || 0, currency: 'USD' },
        shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'US' },
        deliveryTime: { '@type': 'ShippingDeliveryTime', handlingTime: { '@type': 'QuantitativeValue', minValue: 2, maxValue: 3, unitCode: 'DAY' }, transitTime: { '@type': 'QuantitativeValue', minValue: 5, maxValue: 9, unitCode: 'DAY' } }
      }
    }
  };
  const gal = gallery(p);
  const altMain = name + (gal.label ? ' in ' + gal.label : '');
  if (gal.photos.length) schema.image = gal.photos; else if (img) schema.image = img;
  if (Number(p.review_count) > 0 && Number(p.rating) > 0) schema.aggregateRating = { '@type': 'AggregateRating', ratingValue: Number(p.rating), reviewCount: Number(p.review_count), bestRating: 5, worstRating: 1 };
  html = swap(html, '<script type="application/ld+json" id="ld-json"></script>',
    `<script type="application/ld+json" id="ld-json">${JSON.stringify(schema).replace(/</g, '\\u003c')}</script>`);

  // Main photo and thumbnails in the page itself, with alt text (the page's own script takes over the same image)
  if (gal.photos.length) {
    const st = 'width:100%;height:100%;object-fit:contain;position:absolute;inset:0;border-radius:6px;z-index:1;';
    html = swap(html, '<div class="main-img" id="main-img"></div>', `<div class="main-img" id="main-img"><img id="active-main-img" src="${esc(gal.photos[0])}" alt="${esc(altMain)}" style="${st}"/></div>`);
    const th = gal.photos.map((src, i) => `<div class="thumb${i === 0 ? ' active' : ''}"><img src="${esc(src)}" alt="${esc(altMain + (i ? ' — photo ' + (i + 1) : ''))}" loading="lazy" style="width:100%;height:100%;object-fit:cover;"/></div>`).join('');
    html = swap(html, '<div class="thumbs" id="thumbs"></div>', `<div class="thumbs" id="thumbs">${th}</div>`);
  }

  // <body>: name, category, price, stock, description (the page's own script then takes over as usual)
  html = swap(html, '<span id="bc-name">Loading...</span>', `<span id="bc-name">${esc(name)}</span>`);
  html = swap(html, "<a href='/' id='bc-cat'>Shop</a>", `<a href="${esc(catHref(p.cat))}" id="bc-cat">${esc(cat)}</a>`);
  html = swap(html, '<h1 class="pdp-title" id="pdp-title">Loading...</h1>', `<h1 class="pdp-title" id="pdp-title">${esc(name)}</h1>`);
  if (price) html = html.replace(/(<span class="pdp-price" id="pdp-price">)(<\/span>)/, (_, a, b) => a + money(price) + b);
  // Delivery line and dimensions in the page itself (what Google reads before the page's script runs)
  const ship = Number(p.shipping_cost) || 0;
  if (ship > 0) html = html.replace('<span id="shipping-cost-text">Free shipping</span>', () => `<span id="shipping-cost-text">White-glove delivery: <strong>${money(ship)}</strong> <span style="opacity:.75">· placed in the room you choose</span></span>`);
  const dimParts = String(p.dims || '').split(/[×xX]/).map((s) => s.trim()).filter(Boolean);
  if (dimParts.length >= 3) {
    ['w', 'd', 'h'].forEach((k, i) => {
      html = html.replace(`<div class="dim-val" id="dim-${k}">—</div>`, () => `<div class="dim-val" id="dim-${k}">${esc(dimParts[i])}${dimParts[i].includes('"') ? '' : '"'}</div>`);
    });
  }
  if (!available) html = swap(html, '<div class="tmini" id="stock-mini"><span>✓</span> In Stock</div>', '<div class="tmini" id="stock-mini"><span>✕</span> Out of Stock</div>');
  const d = firstDelivery(p);
  if (d && d.ship === 'freight') html = swap(html, '<span id="delivery-text">Ships within <strong>7–12 business days</strong></span>', '<span id="delivery-text">Ships by freight: delivery in about <strong>3–4 weeks</strong></span>');
  if (descText) {
    const paras = rawDesc.split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean).map((t) => `<p>${esc(t)}</p>`).join('');
    html = html.replace(/(<div id="pdp-description-left"[^>]*>)(<\/div>)/, (_, a, b) => a + paras + b);
  }
  if (rawFeat.trim()) {
    const items = rawFeat.split('\n').map((t) => t.trim()).filter(Boolean).map((t) => `<li>${esc(t)}</li>`).join('');
    html = html.replace(/(<ul id="pdp-features-list-left"[^>]*>)(<\/ul>)/, (_, a, b) => a + items + b);
  }

  // Collection + You May Also Like rows (the page's own script leaves these as they are)
  let rows = { coll: [], rel: [] };
  try { rows = await getRows(p); } catch (e) { /* page's own script fills the rows instead */ }
  if (rows.coll.length) {
    const collName = String(p.collection).trim();
    const short = collName.replace(/^the\s+/i, '').replace(/\s+collection$/i, '');
    const cards = rows.coll.map((rp) => rowCard(rp, mainImage(rp), money(landingPrice(rp) || Number(rp.price) || 0), '<span class="rel-add">View</span>')).join('');
    html = swap(html, '<div class="coll-section" id="coll-section" style="display:none;">', '<div class="coll-section" id="coll-section" style="display:block;">');
    html = swap(html, '<div class="coll-sub" id="coll-sub"></div>', `<div class="coll-sub" id="coll-sub">${esc('Pieces from the ' + short + ' Collection, designed to work together with the ' + String(p.name || '').replace(/^The\s+/i, '') + '.')}</div>`);
    html = swap(html, "<a class='coll-link' href='/collections' id='coll-link'>View the full collection →</a>", `<a class='coll-link' href='collections.html?collection=${esc(encodeURIComponent(collName))}' id='coll-link'>${esc('View the full ' + short + ' collection →')}</a>`);
    html = swap(html, '<div class="coll-track" id="coll-track"></div>', `<div class="coll-track" id="coll-track" data-ssr="1">${cards}</div>`);
  }
  if (rows.rel.length) {
    const cards = rows.rel.map((rp) => {
      const f0 = Array.isArray(rp.finishes) && rp.finishes[0];
      const img = (f0 && f0.photos && f0.photos[0]) || rp.img || '';
      const btn = `<span class="rel-add" role="button" style="display:inline-block" onclick="event.preventDefault();event.stopPropagation();quickAddToCart(${JSON.stringify(rp.id)})">Add to Cart</span>`;
      return rowCard(rp, img, '$' + Number(rp.price).toLocaleString('en-US'), btn);
    }).join('');
    html = swap(html, '<div class="carousel-track" id="carousel-track"></div>', `<div class="carousel-track" id="carousel-track" data-ssr="1">${cards}</div>`);
  }

  headers.set('cache-control', 'public, max-age=0, must-revalidate');
  return new Response(html, { status: 200, headers });
};

export const config = { path: ['/products/*', '/product-detail.html', '/product-detail'] };
