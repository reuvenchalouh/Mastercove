// HerNest stock check (background function: can run up to 15 minutes).
// Started every morning by hernest-stock-sync.js, or any time from admin ("Check HerNest stock now").
//
// What it does:
//   1. Finds every finish / fabric / size on mastercove.com that links to a HerNest product page.
//   2. Opens each HerNest page (slowly, one at a time) and reads its stock signals.
//      HerNest's site blocks visitors who open pages too fast (HTTP 403), so the check runs
//      in several short rounds each morning, each picking up the pages not yet checked that day.
//      If HerNest blocks a round, it stops right away and the next round goes slower.
//   3. Also reads HerNest's category pages: sold-out items disappear from those listings.
//   4. In "report" mode it only records what it saw (table stock_check_runs).
//      In "apply" mode it also marks options in/out of stock and emails a summary.
// Backup check: the "MC Stock Check" bookmark, clicked on hernest.com, reads the pages in the owner's
// Chrome, saves what it saw (al_stage 'hn-chrome-sigs') and calls this function to apply it.
// The mode is stored in Supabase (sync_settings → hernest_mode), so it can be switched without a deploy.

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { Resend } = require('resend');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);
const resend = new Resend(process.env.RESEND_API_KEY);

// ─── Settings ───────────────────────────────────────────────
const OWNER_EMAIL = 'mastercovestore@gmail.com';
const BASE = 'https://www.hernest.com';
const PARALLEL = 1;            // pages checked at the same time (HerNest blocks fast visitors)
const PAUSE_MS = 4000;         // starting pause between pages; goes up after a block (stored in hernest_state 'pace')
const MAX_PAUSE_MS = 15000;
const LAST_ROUND_UTC = 12 * 60 + 45; // the last scheduled round of the morning starts after 12:45 UTC
const PAGE_TIMEOUT_MS = 12000; // give up on one page after 12 seconds
const TIME_BUDGET_MS = 13 * 60 * 1000; // background functions stop at 15 minutes
const MAX_FAILURE_RATE = 0.5;  // if more than half the pages fail, change nothing
const MAX_OUT_RATE = 0.5;      // if more than half come back sold out, assume something is wrong and change nothing
const DELIVERY_CUTOFF_DAYS = 35; // delivery starting this many days out (or more) = treated as sold out / preorder
const WATCH_IDS = ['8742'];    // known sold-out item used to verify the signals (Casimir Side Table)
// Category pages that always get scanned (others are discovered from HerNest's menus)
const SEED_CATEGORIES = [
  'media-consoles-c-52', 'dining-tables-c-62', 'dining-chairs-c-61', 'coffee-tables-c-51',
  'sideboards-and-buffets-c-59', 'sofas-c-315', 'beds-c-1033', 'bathroom-vanities-c-1034',
  'sectional-sofas-c-320', 'end-and-side-tables-c-57', 'dressers-c-67'
];
// ────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const syncToken = () => crypto.createHash('sha256').update('hernest-sync:' + (process.env.SUPABASE_SERVICE_KEY || '')).digest('hex');

async function isAllowed(event) {
  const h = event.headers || {};
  if ((h['x-sync-token'] || '') === syncToken()) return true;
  const pw = h['x-admin-password'] || h['X-Admin-Password'] || '';
  if (!pw || pw.length > 200) return false;
  const { data, error } = await supabase.rpc('verify_admin_password', { pw });
  return !error && data === true;
}

function isHernest(link) {
  return typeof link === 'string' && /hernest\.com\/(products|item)\/[^?#]*-p-\d+\.html/i.test(link);
}
function pidOf(link) {
  const m = String(link || '').match(/-p-(\d+)\.html/i);
  return m ? m[1] : null;
}

// Every finish / fabric / size with its own HerNest link. Keeps a reference so the flag can be flipped.
// Parent options (a "Fabric Only" group, or a size) follow their children:
// a parent is out of stock only when every linked option under it is out.
function rollupStock(p) {
  const hasLink = o => !!(o && o.link);
  const finOut = f => {
    const fabs = (f.fabrics || []).filter(b => b && typeof b === 'object');
    if (fabs.length && fabs.some(hasLink)) f.outOfStock = fabs.every(b => b.outOfStock === true);
    return f.outOfStock === true;
  };
  (p.finishes || []).forEach(finOut);
  (p.top_sizes || []).forEach(s => {
    const fins = (s.finishes || []).filter(f => f && typeof f === 'object');
    if (!fins.length) return;
    const linked = fins.some(f => hasLink(f) || (f.fabrics || []).some(hasLink));
    const outs = fins.map(finOut);
    if (linked) s.outOfStock = outs.every(Boolean);
  });
}

function collectOptions(p) {
  const out = [];
  const label = (...parts) => parts.filter(Boolean).join(' / ');
  (p.finishes || []).forEach(f => {
    if (isHernest(f.link)) out.push({ obj: f, link: f.link, label: label(f.name) });
    (f.sizes || []).forEach(sz => { if (sz && isHernest(sz.link)) out.push({ obj: sz, link: sz.link, label: label(f.name, sz.name) }); });
    (f.fabrics || []).forEach(b => { if (isHernest(b.link)) out.push({ obj: b, link: b.link, label: label(f.name !== 'Fabric Only' && f.name, b.name) }); });
  });
  (p.top_sizes || []).forEach(s => {
    let child = 0;
    (s.finishes || []).forEach(f => {
      if (isHernest(f.link)) { child++; out.push({ obj: f, link: f.link, label: label(s.name, f.name) }); }
      (f.fabrics || []).forEach(b => { if (isHernest(b.link)) { child++; out.push({ obj: b, link: b.link, label: label(s.name, f.name !== 'Fabric Only' && f.name, b.name) }); } });
    });
    if (!child && isHernest(s.link)) out.push({ obj: s, link: s.link, label: label(s.name) });
  });
  // Product with no linked options: use the product's supplier link for all its finishes
  if (!out.length && isHernest(p.supplier_link)) {
    (p.finishes || []).forEach(f => out.push({ obj: f, link: p.supplier_link, label: label(f.name) }));
  }
  return out;
}

async function fetchPage(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), PAGE_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });
    const text = await r.text();
    if (r.status === 403 || r.status === 429) { const e = new Error('HTTP ' + r.status); e.blocked = true; throw e; }
    if (r.status !== 200 && r.status !== 404 && r.status !== 410) throw new Error('HTTP ' + r.status);
    return { status: r.status, finalUrl: r.url || url, html: text };
  } finally {
    clearTimeout(t);
  }
}

function around(html, re, max, width) {
  const out = [];
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let m;
  while ((m = g.exec(html)) && out.length < max) {
    const s = Math.max(0, m.index - width), e = Math.min(html.length, m.index + m[0].length + width);
    out.push(html.slice(s, e).replace(/\s+/g, ' '));
  }
  return out;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
// Finds HerNest's delivery estimate (e.g. "Free Threshold Delivery ... Oct 18-Oct 25") and returns days until it starts
function readDelivery(html) {
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const re = /delivery[^.]{0,80}?\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\s*(?:-|–|to)\s*(?:(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+)?(\d{1,2})/i;
  const m = text.match(re);
  if (!m) return null;
  const now = new Date();
  const mon = MONTHS[m[1].toLowerCase()];
  let start = new Date(Date.UTC(now.getUTCFullYear(), mon, parseInt(m[2], 10)));
  if (start.getTime() < now.getTime() - 60 * 86400000) start = new Date(Date.UTC(now.getUTCFullYear() + 1, mon, parseInt(m[2], 10)));
  const days = Math.ceil((start.getTime() - now.getTime()) / 86400000);
  const endMon = m[3] ? MONTHS[m[3].toLowerCase()] : mon;
  let end = new Date(Date.UTC(start.getUTCFullYear(), endMon, parseInt(m[4], 10)));
  if (end < start) end = new Date(Date.UTC(start.getUTCFullYear() + 1, endMon, parseInt(m[4], 10)));
  return { text: m[0].slice(-40), days, start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

// Reads every stock-related signal from one HerNest product page
function readSignals(pid, page, detailed) {
  const html = page.html || '';
  const canon = (html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i) || [])[1] || '';
  const finalPid = pidOf(page.finalUrl);
  const canonPid = pidOf(canon);
  const title = ((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '').trim();
  const sig = {
    http: page.status,
    len: html.length,
    final: page.finalUrl,
    canonical: canon,
    title: title.slice(0, 120),
    // Sold-out HerNest links bounce to the homepage: no product ID left in the final URL or the canonical tag
    gone: page.status === 404 || page.status === 410 || !finalPid || (!!canon && !canonPid),
    // A real redirect to another product. (A canonical tag pointing at a sister listing is normal, so it's only noted.)
    otherProduct: !!(finalPid && finalPid !== pid),
    canonicalOther: !!(canonPid && canonPid !== pid),
    ld: [...html.matchAll(/schema\.org\/(InStock|OutOfStock|PreOrder|BackOrder|SoldOut|Discontinued|LimitedAvailability|InStoreOnly|OnlineOnly)/gi)].map(m => m[1]),
    meta: [...html.matchAll(/<meta[^>]+(?:product:availability|og:availability)[^>]+content=["']([^"']+)["']/gi)].map(m => m[1]),
    soldOutText: (html.match(/sold[\s-]*out/gi) || []).length,
    outOfStockText: (html.match(/out[\s-]*of[\s-]*stock/gi) || []).length,
    preorderText: (html.match(/pre[\s-]*order/gi) || []).length,
    notifyText: (html.match(/notify\s+me/gi) || []).length,
    stockNums: [...html.matchAll(/"(?:stock|stocks|quantity|qty|inventory|inventory_quantity|stockNum|stock_num|availableStock|available_stock)"\s*:\s*"?(-?\d+)/gi)].slice(0, 10).map(m => m[0]),
    delivery: readDelivery(html),
    flags: [...html.matchAll(/"(?:soldOut|sold_out|isSoldOut|is_sold_out|outOfStock|out_of_stock|available|isAvailable|in_stock|inStock)"\s*:\s*(true|false|0|1|"[^"]{0,20}")/gi)].slice(0, 10).map(m => m[0])
  };
  if (detailed) {
    sig.scripts = [...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].slice(0, 10).map(m => m[1]);
    sig.apiPaths = [...new Set([...html.matchAll(/["'`]((?:https?:)?\/\/[^"'`\s]*\/api\/[^"'`\s]{0,80}|\/api\/[^"'`\s]{1,80})["'`]/gi)].map(m => m[1]))].slice(0, 15);
    sig.snippets = around(html, /stock|inventory|sold.?out|availab/i, 6, 90);
  }
  return sig;
}

// Turns signals into a decision. null = not sure, leave it alone.
function decide(sig, inCategory, useDelivery) {
  if (!sig) return null;
  if (sig.gone) return { out: true, why: 'Link goes to HerNest homepage (sold out)' };
  if (sig.otherProduct) return { out: true, why: 'Link now opens a different HerNest product' };
  const ld = sig.ld.map(x => x.toLowerCase());
  if (ld.length && ld.every(x => /outofstock|soldout|discontinued/.test(x))) return { out: true, why: 'Marked sold out on HerNest page' };
  if (useDelivery && sig.delivery && sig.delivery.days >= DELIVERY_CUTOFF_DAYS) return { out: true, why: 'Delivery not until ' + sig.delivery.start + ' (preorder)' };
  // The product page opened normally
  return { out: false, why: 'Product page is live on HerNest' + (sig.delivery ? ', delivery from ' + sig.delivery.start : '') };
}

const ORDER_BUFFER_DAYS = 2; // time for us to place the order with HerNest
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// Delivery estimate shown on the product page for one option
function deliveryFor(sig) {
  if (!sig || !sig.delivery || !sig.delivery.start) return null;
  return { start: addDays(sig.delivery.start, ORDER_BUFFER_DAYS), end: addDays(sig.delivery.end || sig.delivery.start, ORDER_BUFFER_DAYS), src: 'hernest' };
}

// Opens pages one after another. Stops for the round as soon as HerNest blocks a page.
const pool = { pause: PAUSE_MS, blocked: false };
async function runPool(items, worker, deadline) {
  let i = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (i < items.length && Date.now() < deadline && !pool.blocked) { const n = i++; await worker(items[n]); if (!pool.blocked) await sleep(pool.pause); }
  }));
}

// Small key/value store for the check's progress (table hernest_state)
async function getState(k) {
  const { data } = await supabase.from('hernest_state').select('data').eq('k', k).maybeSingle();
  return data ? data.data : null;
}
async function setState(k, v) {
  await supabase.from('hernest_state').upsert({ k, data: v, updated_at: new Date().toISOString() });
}
// Today's date in New York (rounds before midnight and after belong to different days)
const nyDay = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

// Collects every product ID shown on HerNest's category pages
// Read once per day; later rounds reuse the saved listing.
async function scanCategories(deadline) {
  const key = 'cat-' + nyDay();
  const saved = await getState(key);
  if (saved && saved.ok >= 5) return { listed: new Set(saved.listed), categories: saved.categories, ok: saved.ok, failed: saved.failed, cached: true };
  const cats = new Set(SEED_CATEGORIES.map(c => BASE + '/category/' + c + '.html'));
  try {
    const home = await fetchPage(BASE + '/');
    for (const m of (home.html || '').matchAll(/\/category\/([a-z0-9-]+-c-\d+)\.html/gi)) cats.add(BASE + '/category/' + m[1] + '.html');
  } catch (e) { if (e && e.blocked) pool.blocked = true; }
  if (!pool.blocked) await sleep(pool.pause);
  const listed = new Set();
  let ok = 0, failed = 0;
  await runPool([...cats], async (url) => {
    try {
      const pg = await fetchPage(url);
      if (pg.status !== 200) { failed++; return; }
      ok++;
      for (const m of (pg.html || '').matchAll(/-p-(\d+)\.html/gi)) listed.add(m[1]);
    } catch (e) { failed++; if (e && e.blocked) pool.blocked = true; }
  }, deadline);
  const res = { listed, categories: cats.size, ok, failed };
  if (!pool.blocked && ok >= 5) await setState(key, { listed: [...listed], categories: cats.size, ok, failed });
  return res;
}

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function emailOwner(subject, bodyHtml) {
  try {
    await resend.emails.send({ from: 'HerNest Stock Update <orders@mastercove.com>', to: OWNER_EMAIL, subject, html:
      `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1C1A17;max-width:600px;">${bodyHtml}</div>` });
  } catch (e) { console.error('Email failed:', e.message); }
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

const dayOf = (ts) => new Date(ts).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

exports.handler = async function(event) {
  let body = {};
  try { body = JSON.parse(event.body || '{}') || {}; } catch (e) { body = {}; }
  const chromeTok = body.chromeToken ? await getState('chrome-token') : null;
  const chrome = !!(chromeTok && chromeTok.value && body.chromeToken === chromeTok.value);
  if (!chrome && !(await isAllowed(event))) return { statusCode: 401, body: 'Not authorized' };
  const scheduled = ((event.headers || {})['x-sync-token'] || '') === syncToken();
  const started = Date.now();
  const deadline = started + TIME_BUDGET_MS;
  const day = nyDay();

  // Only one round at a time (a round that crashed frees the slot after 15 minutes)
  const running = await getState('running');
  if (running && started - running.at < 15 * 60 * 1000) return { statusCode: 200, body: 'Another round is still running' };
  await setState('running', { at: started });

  const { data: setting } = await supabase.from('sync_settings').select('value').eq('key', 'hernest_mode').maybeSingle();
  const mode = (setting && setting.value) === 'apply' ? 'apply' : 'report';
  const { data: dSetting } = await supabase.from('sync_settings').select('value').eq('key', 'hernest_delivery_rule').maybeSingle();
  const useDelivery = !!(dSetting && dSetting.value === 'on');
  // Options the owner set by hand (table stock_locks, by HerNest product ID) are forced to that state
  const { data: lockRows } = await supabase.from('stock_locks').select('supplier_pid,locked_out');
  const locks = Object.fromEntries((lockRows || []).map(r => [String(r.supplier_pid), r.locked_out !== false]));
  const pace = await getState('pace');
  pool.pause = Math.min(MAX_PAUSE_MS, Math.max(PAUSE_MS, (pace && pace.pause) || PAUSE_MS));
  pool.blocked = false;
  const { data: run } = await supabase.from('stock_check_runs').insert({ supplier: 'hernest', mode, summary: 'running' }).select('id').single();
  const runId = run && run.id;

  try {
    const { data: products, error } = await selectAllProducts('id,name,status,finishes,top_sizes,supplier_link');
    if (error) throw new Error('Could not load products: ' + error.message);

    const options = [];
    for (const p of products || []) for (const o of collectOptions(p)) {
      const pid = pidOf(o.link);
      if (pid) options.push({ ...o, pid, product: p });
    }
    const pages = {};
    for (const o of options) if (!pages[o.pid]) pages[o.pid] = o.link.replace(/[?#].*$/, '').replace('/item/', '/products/');
    const allPids = Object.keys(pages);

    // Pages not checked yet today, oldest first
    const { data: seenRows } = await supabase.from('hernest_seen').select('pid,checked_at');
    const seenAt = Object.fromEntries((seenRows || []).map(r => [r.pid, r.checked_at]));
    const age = (pid) => seenAt[pid] ? new Date(seenAt[pid]).getTime() : 0;
    const notToday = () => allPids.filter(pid => !seenAt[pid] || dayOf(seenAt[pid]) !== day);
    let todo = notToday().sort((a, b) => age(a) - age(b));
    if (!todo.length && !scheduled) todo = allPids.slice().sort((a, b) => age(a) - age(b)); // "Check now" from admin re-checks the oldest
    todo = [...todo.filter(p => WATCH_IDS.includes(p)), ...todo.filter(p => !WATCH_IDS.includes(p))];

    // Bookmark run: pages already read in the owner's Chrome
    let chromeSigs = null;
    if (chrome) {
      const { data: st } = await supabase.from('al_stage').select('data').eq('k', 'hn-chrome-sigs').maybeSingle();
      const got = (st && st.data && st.data.sigs) || {};
      chromeSigs = {};
      for (const pid of Object.keys(got)) if (pages[pid]) chromeSigs[pid] = got[pid];
      todo = Object.keys(chromeSigs);
    }

    const daily = (await getState('day-' + day)) || { wentOut: [], cameBack: [], emailed: false, rounds: 0, blocks: 0 };
    daily.rounds++;

    let cat = { listed: new Set(), categories: 0, ok: 0, failed: 0 };
    const sigs = {};
    let failed = 0, attempted = 0;
    const errors = {};
    if (chrome) {
      Object.assign(sigs, chromeSigs);
      attempted = todo.length;
    } else if (todo.length) {
      // 1) category listings (once a day)  2) each product page
      cat = await scanCategories(started + 3 * 60 * 1000);
      let detailedCount = 0;
      await runPool(todo, async (pid) => {
        try {
          const detailed = WATCH_IDS.includes(pid) || detailedCount++ < 4;
          sigs[pid] = readSignals(pid, await fetchPage(pages[pid]), detailed);
          attempted++;
        } catch (e) {
          if (e && e.blocked) { pool.blocked = true; errors['blocked by HerNest (' + e.message + ')'] = 1; return; }
          attempted++;
          failed++;
          const msg = (e && e.name === 'AbortError') ? 'timed out' : ((e && e.message) || 'error');
          errors[msg] = (errors[msg] || 0) + 1;
        }
      }, deadline);
    }
    const catUsable = cat.ok >= 5 && cat.listed.size >= 50;

    // Remember which pages were read today
    const checkedPids = Object.keys(sigs);
    const nowIso = new Date().toISOString();
    if (checkedPids.length) {
      await supabase.from('hernest_seen').upsert(checkedPids.map(pid => ({ pid, checked_at: nowIso })));
      checkedPids.forEach(pid => { seenAt[pid] = nowIso; });
    }

    // Pages this round actually tried (the pool takes them in order)
    const pagesOut = todo.slice(0, attempted).map(pid => {
      const inCat = catUsable ? cat.listed.has(pid) : null;
      const d = decide(sigs[pid], inCat, useDelivery);
      return { pid, url: pages[pid], inCategory: inCat, verdict: d ? (d.out ? 'OUT' : 'IN') : '?', why: d && d.why, sig: sigs[pid] || null };
    });

    let applied = { wentOut: [], cameBack: [], updated: 0 };
    const outCount = pagesOut.filter(x => x.verdict === 'OUT').length;
    const judged = pagesOut.filter(x => x.verdict !== '?').length;
    const suspicious = judged >= 20 && outCount / judged > MAX_OUT_RATE;
    const tooManyFailures = (attempted >= 10 && failed / attempted > MAX_FAILURE_RATE) || suspicious;
    if (mode === 'apply' && !tooManyFailures) {
      const byPid = Object.fromEntries(pagesOut.map(x => [x.pid, x]));
      const changed = new Map();
      for (const o of options) {
        const r = byPid[o.pid];
        if (o.pid in locks) {
          const want = locks[o.pid];
          if ((o.obj.outOfStock === true) !== want) { o.obj.outOfStock = want; changed.set(o.product.id, o.product); (want ? applied.wentOut : applied.cameBack).push({ product: o.product.name, label: o.label, why: 'Locked by owner' }); }
          continue;
        }
        if (!r || !r.sig || r.verdict === '?') continue;
        // Delivery estimate for the product page (never touches prices)
        const est = r.verdict === 'OUT' ? null : deliveryFor(r.sig);
        if (JSON.stringify(o.obj.delivery || null) !== JSON.stringify(est)) {
          if (est) o.obj.delivery = est; else delete o.obj.delivery;
          changed.set(o.product.id, o.product);
        }
        if (o.obj.stockLocked === true) continue; // set by hand: leave it alone
        const out = r.verdict === 'OUT';
        if ((o.obj.outOfStock === true) !== out) {
          o.obj.outOfStock = out;
          changed.set(o.product.id, o.product);
          (out ? applied.wentOut : applied.cameBack).push({ product: o.product.name, label: o.label, why: r.why });
        }
      }
      for (const p of changed.values()) {
        rollupStock(p);
        const { error: upErr } = await supabase.from('products').update({ finishes: p.finishes, top_sizes: p.top_sizes }).eq('id', p.id);
        if (upErr) console.error('Update failed for', p.id, upErr.message); else applied.updated++;
      }
    }

    // Pace for the next round: slow down after a block
    if (chrome) { /* the bookmark keeps its own pace */ } else if (pool.blocked) {
      daily.blocks++;
      await setState('pace', { pause: Math.min(MAX_PAUSE_MS, Math.round(pool.pause * 1.5)), at: nowIso });
    } else if (checkedPids.length >= 30 && pool.pause > PAUSE_MS) {
      await setState('pace', { pause: Math.max(PAUSE_MS, Math.round(pool.pause * 0.85)), at: nowIso }); // clean round: ease back
    }

    // One email per day: the day's changes, sent when every page is done (or after the last round)
    if (!chrome) {
      daily.wentOut.push(...applied.wentOut);
      daily.cameBack.push(...applied.cameBack);
    }
    const left = notToday().length;
    const nowUtc = new Date(); const minsUtc = nowUtc.getUTCHours() * 60 + nowUtc.getUTCMinutes();
    const lastRound = scheduled && minsUtc >= LAST_ROUND_UTC;
    const rows = (list) => list.map(c => `<li style="margin:0 0 6px;">${escapeHtml(c.product)} — <b>${escapeHtml(c.label || 'default')}</b> <span style="color:#A8A09A;">(${escapeHtml(c.why)})</span></li>`).join('');
    const changesHtml = (d) => `${d.wentOut.length ? `<p><b>Marked OUT of stock (${d.wentOut.length}):</b></p><ul>${rows(d.wentOut)}</ul>` : ''}
           ${d.cameBack.length ? `<p><b>Back IN stock (${d.cameBack.length}):</b></p><ul>${rows(d.cameBack)}</ul>` : ''}`;
    if (chrome) {
      if (applied.wentOut.length || applied.cameBack.length)
        await emailOwner(`HerNest stock (Chrome check): ${applied.wentOut.length} out, ${applied.cameBack.length} back in`,
          `<h2 style="font-family:Georgia,serif;font-weight:400;">HerNest stock check (from your Chrome)</h2>${changesHtml(applied)}`);
    } else if (!daily.emailed && (left === 0 || lastRound)) {
      daily.emailed = true;
      if (left > 0) {
        await emailOwner(`HerNest stock check: ${left} of ${allPids.length} pages not checked today`,
          `<h2 style="font-family:Georgia,serif;font-weight:400;">HerNest stock check</h2>
           <p>${allPids.length - left} of ${allPids.length} HerNest pages were checked this morning. HerNest's site blocked the check ${daily.blocks} time(s) (or pages didn't load), so ${left} pages weren't reached. Nothing was changed on those pages; they'll be checked first tomorrow.</p>
           <p><b>To check them now:</b> open www.hernest.com in Chrome and click your <b>MC Stock Check</b> bookmark (keep the tab open, about 40 minutes).</p>
           ${changesHtml(daily)}`);
      } else if (daily.wentOut.length || daily.cameBack.length) {
        await emailOwner(`HerNest stock: ${daily.wentOut.length} out, ${daily.cameBack.length} back in`,
          `<h2 style="font-family:Georgia,serif;font-weight:400;">HerNest stock check</h2>${changesHtml(daily)}`);
      }
    } else if (daily.emailed && (applied.wentOut.length || applied.cameBack.length)) {
      await emailOwner(`HerNest stock: ${applied.wentOut.length} out, ${applied.cameBack.length} back in`,
        `<h2 style="font-family:Georgia,serif;font-weight:400;">HerNest stock check</h2>${changesHtml(applied)}`);
    }
    if (suspicious) {
      await emailOwner('HerNest stock check FAILED: nothing was changed',
        `<p>${outCount} of ${judged} HerNest pages looked sold out, which is unusually high, so nothing was changed. HerNest may be blocking the check or changed its site.</p>`);
    }
    await setState('day-' + day, daily);

    const counts = pagesOut.reduce((a, x) => (a[x.verdict] = (a[x.verdict] || 0) + 1, a), {});
    const summary = `${mode} ${chrome ? 'Chrome check' : 'round ' + daily.rounds}: ${allPids.length} HerNest pages, ${todo.length} to do, ${checkedPids.length} checked, ${failed} failed${pool.blocked ? ', BLOCKED by HerNest (stopped early)' : ''}, ${left} left today. Verdicts OUT ${counts.OUT || 0}, IN ${counts.IN || 0}, unsure ${counts['?'] || 0}. Categories ${cat.ok}/${cat.categories} read${cat.cached ? ' (saved)' : ''}, ${cat.listed.size} listed IDs. Pace ${pool.pause / 1000}s.` +
      (mode === 'apply' ? ` Applied: ${applied.wentOut.length} out, ${applied.cameBack.length} back in.` : '') + (tooManyFailures ? ' ABORTED (too many failures).' : '');
    await supabase.from('stock_check_runs').update({
      finished_at: new Date().toISOString(), summary,
      details: { errors, categories: { read: cat.ok, total: cat.categories, listed: cat.listed.size, usable: catUsable }, pages: pagesOut, applied }
    }).eq('id', runId);
    if (chrome) await supabase.from('al_stage').upsert({ k: 'hn-chrome-sigs', data: { sigs: {}, applied: new Date().toISOString(), summary: summary.slice(0, 400) } });
    await setState('running', { at: 0 });
    console.log(summary);
    return { statusCode: 200, body: summary };
  } catch (e) {
    console.error('HerNest check crashed:', e);
    await setState('running', { at: 0 });
    if (runId) await supabase.from('stock_check_runs').update({ finished_at: new Date().toISOString(), summary: 'crashed: ' + (e && e.message) }).eq('id', runId);
    await emailOwner('HerNest stock check crashed: nothing was changed', `<p>${escapeHtml(e && e.message)}</p>`);
    return { statusCode: 500, body: 'crashed' };
  }
};

module.exports.syncToken = syncToken;
