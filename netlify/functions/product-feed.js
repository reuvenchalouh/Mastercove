const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// Map internal category codes to Google product categories / product types
const CATEGORY_MAP = {
  dresser:    { google: 'Furniture > Bedroom Furniture > Dressers', type: 'Bedroom Furniture > Dressers' },
  sideboard:  { google: 'Furniture > Dining Room Furniture > Sideboards & Buffets', type: 'Dining Room Furniture > Sideboards' },
  tv:         { google: 'Furniture > Entertainment Centers & TV Stands', type: 'Living Room Furniture > TV Consoles' },
  sidetable:  { google: 'Furniture > Tables', type: 'Living Room Furniture > Tables' },
  nightstand: { google: 'Furniture > Bedroom Furniture > Nightstands', type: 'Bedroom Furniture > Nightstands' },
  shoe:       { google: 'Furniture > Entryway Furniture > Shoe Storage', type: 'Entryway Furniture > Shoe Storage' },
  bookcase:   { google: 'Furniture > Bookcases', type: 'Living Room Furniture > Bookcases' },
  desk:       { google: 'Furniture > Office Furniture > Desks', type: 'Office Furniture > Desks' },
  chair:      { google: 'Furniture > Chairs', type: 'Dining Room Furniture > Chairs' },
  sofa:       { google: 'Furniture > Sofas', type: 'Living Room Furniture > Sofas' },
  sectional:  { google: 'Furniture > Sofas', type: 'Living Room Furniture > Sectional Sofas' },
  armchair:   { google: 'Furniture > Chairs', type: 'Living Room Furniture > Lounge Chairs & Armchairs' },
  accentchair:{ google: 'Furniture > Chairs', type: 'Living Room Furniture > Accent Chairs' },
  bar:        { google: 'Furniture > Bar Furniture', type: 'Living Room Furniture > Bar Cabinets' },
  bed:        { google: 'Furniture > Beds & Accessories > Beds & Bed Frames', type: 'Bedroom Furniture > Beds' },
  chest:      { google: 'Furniture > Cabinets & Storage > Dressers', type: 'Bedroom Furniture > Chests of Drawers' },
  coffeetable:{ google: 'Furniture > Tables > Accent Tables > Coffee Tables', type: 'Living Room Furniture > Coffee Tables' },
  diningtable:{ google: 'Furniture > Tables > Kitchen & Dining Room Tables', type: 'Dining Room Furniture > Dining Tables' },
  vanity:     { google: 'Furniture > Cabinets & Storage > Bathroom Cabinets', type: 'Bathroom Furniture > Bathroom Vanities' },
  bench:      { google: 'Furniture > Benches', type: 'Entryway Furniture > Benches' },
  ottoman:    { google: 'Furniture > Ottomans', type: 'Living Room Furniture > Ottomans' },
  outdoor:    { google: 'Furniture > Outdoor Furniture', type: 'Outdoor Furniture' },
  island:     { google: 'Furniture > Tables > Kitchen & Dining Room Tables', type: 'Kitchen Furniture > Kitchen Islands' },
  wardrobe:   { google: 'Furniture > Cabinets & Storage > Armoires & Wardrobes', type: 'Bedroom Furniture > Wardrobes' },
  crib:       { google: 'Furniture > Baby & Toddler Furniture > Cribs & Toddler Beds', type: 'Kids & Nursery > Cribs & Bassinets' },
  kidsdresser:{ google: 'Furniture > Baby & Toddler Furniture > Changing Tables', type: 'Kids & Nursery > Kids Dressers & Changing Tables' },
  kidsstorage:{ google: 'Furniture > Shelving > Bookcases & Standing Shelves', type: 'Kids & Nursery > Kids Bookcases & Storage' },
  kidsbed:    { google: 'Furniture > Beds & Accessories > Beds & Bed Frames', type: 'Kids & Nursery > Kids Beds' },
  kidsdesk:   { google: 'Furniture > Office Furniture > Desks', type: 'Kids & Nursery > Kids Desks & Play Tables' },
  glider:     { google: 'Furniture > Chairs > Rocking Chairs', type: 'Kids & Nursery > Gliders & Rockers' },
  other:      { google: 'Furniture', type: 'Furniture' }
};

// Words that should appear in a title so Google knows what the product is.
// If the product name doesn't already contain one of the words, the noun is added.
const CATEGORY_NOUN = {
  dresser:['Dresser',['dresser']], chest:['Chest of Drawers',['chest']], nightstand:['Nightstand',['nightstand','bedside']],
  sideboard:['Sideboard',['sideboard','buffet','credenza','cabinet']], tv:['TV Stand',['tv','media','entertainment']],
  bookcase:['Bookcase',['bookcase','bookshelf','shelf','etagere']], desk:['Desk',['desk']],
  chair:['Chair',['chair','stool']], accentchair:['Accent Chair',['chair']], armchair:['Armchair',['chair','lounge']],
  sofa:['Sofa',['sofa','loveseat','couch']], sectional:['Sectional Sofa',['sectional']], bed:['Bed',['bed']],
  coffeetable:['Coffee Table',['coffee table','cocktail table']], diningtable:['Dining Table',['dining table','kitchen table']],
  sidetable:['Side Table',['table']], bar:['Bar Cabinet',['bar','wine']], vanity:['Bathroom Vanity',['vanity']],
  shoe:['Shoe Cabinet',['shoe']], bench:['Bench',['bench']], ottoman:['Ottoman',['ottoman','pouf']], outdoor:['Outdoor Patio Furniture',['outdoor','patio']],
  island:['Kitchen Island',['island']], wardrobe:['Wardrobe',['wardrobe','armoire']],
  crib:['Crib',['crib','bassinet']], kidsdresser:['Kids Dresser',['dresser','chest','changing','changer']], kidsstorage:['Kids Storage',['bookcase','storage','toy','cubby','nightstand','shelf']],
  kidsbed:['Kids Bed',['bed','bunk','loft','daybed','trundle','headboard']], kidsdesk:['Kids Desk',['desk','table']], glider:['Nursery Glider',['glider','rocker','rocking','recliner','chair']]
};

// Materials people search for — picked up only from the product's own name and tagline (so titles stay accurate).
const MATERIALS = ['Solid Oak','White Oak','Walnut','Teak','Acacia','Mango Wood','Burl','Travertine','Marble','Sintered Stone',
  'Linen','Velvet','Boucle','Leather','Performance Fabric','Rattan','Cane','Fluted','Reeded','Oak'];

const SKIP_COLORS = ['', 'default', 'fabric only'];

function cleanText(str) {
  return String(str || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function firstSize(p) {
  return (p.variant_mode === 'size' && Array.isArray(p.top_sizes) && p.top_sizes.length) ? p.top_sizes[0] : null;
}

// Price the customer sees first on the product page. Mirrors the page's own first selection:
// first in-stock size, then the first in-stock finish / fabric / size in admin order.
function landingPrice(p) {
  const num = x => (Number(x) > 0 ? Number(x) : 0);
  const objs = a => (Array.isArray(a) ? a : []).filter(x => x && typeof x === 'object');
  const pick = a => a.find(x => !x.outOfStock) || a[0];
  const byName = a => a.slice(); // admin order
  const ts = objs(p.top_sizes);
  if (p.variant_mode === 'size' && ts.length) {
    const sz = pick(ts); const f = pick(byName(objs(sz.finishes))); const b = f ? pick(objs(f.fabrics)) : null;
    return num(b && b.price) || num(f && f.price) || num(sz.price) || num(p.price);
  }
  const fins = byName(objs(p.finishes));
  if (fins.length) {
    const f = pick(fins); const b = pick(objs(f.fabrics)); const s = pick(objs(f.sizes));
    return num(b && b.price) || num(s && s.price) || num(f.price) || num(p.price);
  }
  return num(p.price);
}

function getColors(p) {
  const names = [];
  const add = n => { n = String(n || '').trim(); if (SKIP_COLORS.indexOf(n.toLowerCase()) === -1 && names.indexOf(n) === -1) names.push(n); };
  const sz = firstSize(p);
  if (sz) (sz.finishes || []).forEach(f => add(f.name));
  else (p.finishes || []).forEach(f => add(f && f.name));
  return names;
}

function getMaterials(p, already) {
  const text = [p.name, p.tagline].map(cleanText).join(' ').toLowerCase();
  const found = [];
  MATERIALS.forEach(m => {
    const low = m.toLowerCase();
    if (found.length >= 2) return;
    if (text.indexOf(low) === -1) return;
    if (already.indexOf(low) !== -1) return;
    if (found.some(f => f.toLowerCase().indexOf(low) !== -1)) return; // skip "Oak" if "Solid Oak" found
    found.push(m);
  });
  return found;
}

// Main wood, read from the product's own description / features ("solid oak", "solid mango wood"...).
// Only "solid ..." wording counts, so a finish color like "oak finish" never turns into a material claim.
const WOOD_NAMES = { oak:'Solid Oak', 'white oak':'Solid White Oak', walnut:'Solid Walnut', teak:'Solid Teak', mango:'Solid Mango Wood',
  acacia:'Solid Acacia Wood', pine:'Solid Pine', ash:'Solid Ash', cherry:'Solid Cherry', maple:'Solid Maple', birch:'Solid Birch' };
function getWood(p) {
  const sz = firstSize(p);
  const text = [p.description, p.features, sz && sz.desc, sz && sz.features].map(cleanText).join(' ').toLowerCase();
  const counts = {};
  const re = /solid (white oak|oak|walnut|teak|mango|acacia|pine|ash|cherry|maple|birch|rubberwood|hardwood|wood|elm|beech|poplar)\b/g;
  let m;
  while ((m = re.exec(text))) counts[m[1]] = (counts[m[1]] || 0) + 1;
  const species = Object.keys(counts).filter(k => WOOD_NAMES[k]).sort((a, b) => counts[b] - counts[a]);
  if (species.length) return WOOD_NAMES[species[0]];
  return Object.keys(counts).length ? 'Solid Wood' : '';
}
// Upholstery fabric from the product's fabric options (e.g. Bouclé, Velvet, Leather)
function getFabric(p) {
  const types = [];
  const scan = fins => (fins || []).forEach(f => ((f && f.fabrics) || []).forEach(b => { if (b && b.type) types.push(String(b.type)); }));
  scan(p.finishes); (p.top_sizes || []).forEach(s => scan(s && s.finishes));
  const t = types.join(' ').toLowerCase();
  const pick = [['bouclé','Bouclé'],['boucle','Bouclé'],['velvet','Velvet'],['faux leather','Faux Leather'],['vegan leather','Vegan Leather'],['leather','Leather'],['linen','Linen'],['chenille','Chenille'],['slub','Slub Weave']].find(x => t.indexOf(x[0]) !== -1);
  return pick ? pick[1] : '';
}

// Searchable titles for Google Shopping only (the site keeps "The [Name] [type]"):
// "The Astor Nightstand" -> "Astor Solid Oak Nightstand – Black / White"
function buildTitle(p) {
  let base = String(p.name || '').replace(/^the\s+/i, '').trim();
  const lower = base.toLowerCase();
  const noun = CATEGORY_NOUN[p.cat];
  if (noun && !noun[1].some(w => lower.indexOf(w) !== -1)) base += ' ' + noun[0];
  // Material words go right after the collection name: "Astor" + "Solid Oak" + "Nightstand"
  let mats = getMaterials(p, lower);
  // Fabric words only on upholstered pieces; frame wood is skipped on sofas and lounge seating
  const UPH = ['sofa','sectional','armchair','accentchair','chair','bed','ottoman','bench'];
  const SOFT = ['sofa','sectional','armchair','accentchair','ottoman'];
  const fabric = UPH.indexOf(p.cat) !== -1 ? getFabric(p) : '';
  const wood = SOFT.indexOf(p.cat) !== -1 ? '' : getWood(p);
  const lead = [];
  if (fabric && lower.indexOf(fabric.toLowerCase()) === -1) lead.push(fabric);
  else if (wood && !mats.some(x => /oak|walnut|teak|mango|acacia/i.test(x)) && lower.indexOf(wood.replace(/^solid /i, '').toLowerCase()) === -1) lead.push(wood);
  if (lead.length) {
    const sp = base.indexOf(' ');
    base = sp > 0 ? base.slice(0, sp) + ' ' + lead.join(' ') + base.slice(sp) : lead.join(' ') + ' ' + base;
    mats = mats.filter(x => lead.join(' ').toLowerCase().indexOf(x.toLowerCase()) === -1);
  }
  if (mats.length) base += ' – ' + mats.join(' ');
  const used = (base + ' ' + mats.join(' ')).toLowerCase();
  const colors = getColors(p).filter(c => used.indexOf(c.toLowerCase()) === -1).slice(0, 2);
  if (colors.length) base += (mats.length ? ', ' : ' – ') + colors.join(' / ');
  return base.slice(0, 150);
}

function buildDescription(p) {
  const sz = firstSize(p);
  let d = cleanText(p.description) || cleanText(sz && sz.desc);
  const feats = cleanText(p.features || (sz && sz.features) || '');
  const tag = cleanText(p.tagline);
  if (d.length < 80) d = [tag, d, feats].filter(Boolean).join(' ');
  return (d || p.name || '').slice(0, 5000);
}

function getHighlights(p) {
  const sz = firstSize(p);
  const raw = String(p.features || (sz && sz.features) || '');
  return raw.split(/\n|•/).map(s => cleanText(s).replace(/^[-*•\s]+/, '')).filter(s => s.length > 3).slice(0, 6).map(s => s.slice(0, 150));
}

function escapeXml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function getMainImage(p) {
  if (p.variant_mode === 'size' && p.top_sizes && p.top_sizes.length) {
    for (var si = 0; si < p.top_sizes.length; si++) {
      var fins = p.top_sizes[si].finishes || [];
      for (var fi = 0; fi < fins.length; fi++) {
        if (fins[fi].photos && fins[fi].photos.length) return fins[fi].photos[0];
      }
    }
  }
  if (p.finishes && p.finishes.length) {
    for (var i = 0; i < p.finishes.length; i++) {
      if (p.finishes[i].photos && p.finishes[i].photos.length) return p.finishes[i].photos[0];
    }
  }
  return p.img || '';
}

function getExtraImages(p, mainImg) {
  var imgs = [];
  var pool = [];
  if (p.variant_mode === 'size' && p.top_sizes && p.top_sizes.length) {
    p.top_sizes.forEach(function(sz){
      (sz.finishes||[]).forEach(function(f){ pool = pool.concat(f.photos||[]); });
    });
  } else if (p.finishes && p.finishes.length) {
    p.finishes.forEach(function(f){ pool = pool.concat(f.photos||[]); });
  }
  pool.forEach(function(url){
    if (url && url !== mainImg && imgs.indexOf(url) === -1) imgs.push(url);
  });
  return imgs.slice(0, 10); // Google allows up to 10 additional images
}

function isInStock(p) {
  if (p.variant_mode === 'size' && p.top_sizes && p.top_sizes.length) {
    return p.top_sizes.some(function(sz){
      return (sz.finishes||[]).some(function(f){ return !f.outOfStock; });
    });
  }
  if (p.finishes && p.finishes.length) {
    return p.finishes.some(function(f){ return !f.outOfStock; });
  }
  return true;
}


// If every orderable option is backordered, returns the earliest ship date (YYYY-MM-DD); otherwise null
function backorderDate(p) {
  var leaves = [];
  var lists = (p.variant_mode === 'size' && p.top_sizes && p.top_sizes.length) ? p.top_sizes : [{ finishes: p.finishes || [] }];
  lists.forEach(function(l){ if (l.outOfStock === true) return; (l.finishes||[]).forEach(function(f){
    if (f.outOfStock) return; var fabs = (f.fabrics||[]).filter(function(b){ return !b.outOfStock; });
    if (fabs.length) leaves = leaves.concat(fabs); else leaves.push(f); }); });
  if (!leaves.length || leaves.some(function(x){ return !x.bo; })) return null;
  return leaves.map(function(x){ return String(x.bo); }).sort()[0];
}

function getBrand(p) {
  return 'Master Cove';
}


// Supabase returns at most 1000 rows per request, so read the products table in pages.
async function selectAllProducts(cols, active) {
  let all = [], from = 0;
  for (;;) {
    let q = supabase.from('products').select(cols).order('id', { ascending: true }).range(from, from + 999);
    if (active) q = q.eq('status', 'active');
    const { data, error } = await q;
    if (error) return { data: null, error };
    all = all.concat(data || []);
    if (!data || data.length < 1000) break;
    from += 1000;
  }
  return { data: all, error: null };
}

exports.handler = async function(event, context) {
  try {
    const res = await selectAllProducts('*', true);
    if (res.error) throw res.error;
    const products = res.data || [];

    let items = '';
    products.forEach(function(p) {
      const catInfo = CATEGORY_MAP[p.cat] || CATEGORY_MAP.other;
      const mainImg = getMainImage(p);
      if (!mainImg) return; // skip products with no usable image
      const extraImages = getExtraImages(p, mainImg);
      const inStock = isInStock(p);
      const shownPrice = landingPrice(p);
      const wasPrice = Number(p.was || 0);
      const onSale = !firstSize(p) && wasPrice > shownPrice;
      const price = (onSale ? wasPrice : shownPrice).toFixed(2);
      const colors = getColors(p);
      const highlights = getHighlights(p);
      const link = p.slug ? ('https://mastercove.com/products/' + p.slug) : ('https://mastercove.com/product-detail.html?id=' + p.id);
      const description = escapeXml(buildDescription(p));

      items += '  <item>\n';
      items += '    <g:id>' + escapeXml(p.id) + '</g:id>\n';
      items += '    <title>' + escapeXml(buildTitle(p)) + '</title>\n';
      items += '    <description>' + description + '</description>\n';
      items += '    <link>' + escapeXml(link) + '</link>\n';
      items += '    <g:image_link>' + escapeXml(mainImg) + '</g:image_link>\n';
      extraImages.forEach(function(img){
        items += '    <g:additional_image_link>' + escapeXml(img) + '</g:additional_image_link>\n';
      });
      const boDate = inStock ? backorderDate(p) : null;
      items += '    <g:availability>' + (inStock ? (boDate ? 'backorder' : 'in stock') : 'out of stock') + '</g:availability>\n';
      if (boDate) items += '    <g:availability_date>' + boDate + 'T00:00-05:00</g:availability_date>\n';
      items += '    <g:price>' + price + ' USD</g:price>\n';
      if (onSale) items += '    <g:sale_price>' + shownPrice.toFixed(2) + ' USD</g:sale_price>\n';
      if (colors.length) items += '    <g:color>' + escapeXml(colors[0]) + '</g:color>\n';
      highlights.forEach(function(h){ items += '    <g:product_highlight>' + escapeXml(h) + '</g:product_highlight>\n'; });
      items += '    <g:condition>new</g:condition>\n';
      items += '    <g:brand>' + escapeXml(getBrand(p)) + '</g:brand>\n';
      items += '    <g:google_product_category>' + escapeXml(catInfo.google) + '</g:google_product_category>\n';
      items += '    <g:product_type>' + escapeXml(catInfo.type) + '</g:product_type>\n';
      items += '    <g:identifier_exists>no</g:identifier_exists>\n';
      items += '    <g:shipping>\n';
      items += '      <g:country>US</g:country>\n';
      items += '      <g:service>Standard</g:service>\n';
      items += '      <g:price>' + Number(p.shipping_cost || 0).toFixed(2) + ' USD</g:price>\n';
      items += '    </g:shipping>\n';
      if (p.dims) {
        items += '    <g:product_detail>\n';
        items += '      <g:section_name>Dimensions</g:section_name>\n';
        items += '      <g:attribute_name>Size</g:attribute_name>\n';
        items += '      <g:attribute_value>' + escapeXml(p.dims) + '</g:attribute_value>\n';
        items += '    </g:product_detail>\n';
      }
      items += '  </item>\n';
    });

    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">\n' +
      '<channel>\n' +
      '  <title>Master Cove Product Feed</title>\n' +
      '  <link>https://mastercove.com</link>\n' +
      '  <description>Master Cove — Furniture built to last</description>\n' +
      items +
      '</channel>\n' +
      '</rss>';

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/xml; charset=UTF-8',
        'Cache-Control': 'public, max-age=3600'
      },
      body: xml
    };
  } catch (e) {
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'text/plain' },
      body: 'Feed generation error: ' + (e.message || e)
    };
  }
};
