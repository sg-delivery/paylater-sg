// PayLater SG — static server + records API (Node, no dependencies).
//
// Security lock (2026-12-17): the browser no longer talks to Supabase
// directly and never receives any Supabase key. It calls POST /api/records
// on this server; only this server talks to Supabase, using
// SUPABASE_SECRET_KEY from the Render environment when Jayson has pasted
// it there, otherwise SUPABASE_PUBLISHABLE_KEY server-side only (so the
// deploy does not break the app before the secret is pasted). Once the
// secret is set and verified, the paylater_* tables get RLS enabled with
// no public policies (SQL prepared separately, run only after Jayson's
// check) and the Publishable key can no longer read them.
//
// The API is deliberately narrow: only the collections and actions the
// app actually uses. It is not a generic database proxy.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://odoayumfghogyxpruvzy.supabase.co').replace(/\/$/, '');

const TABLES = {
  plans: 'paylater_plans',
  orders: 'paylater_orders',
  supplier_orders: 'paylater_supplier_orders',
  singpass_profile: 'paylater_profiles',
  bnpl_agreement: 'paylater_agreements',
};
const ACTIONS = ['records.list', 'records.create', 'records.replace'];
const MAX_BODY = 1024 * 1024;
// Supplier commission (Jayson chose 2026-12-20): company keeps 10% of the
// supplier product price, supplier receives 90%. Example S$100 -> company
// S$10.00, supplier S$90.00. Always calculated on this server, never taken
// from the client. Rounding: commission rounded to nearest cent, payout =
// price - commission, so the two always add back to the price exactly.
const COMMISSION_RATE = 0.10;
function commissionSplit(price) {
  const cents = Math.round(Number(price) * 100);
  if (!Number.isFinite(cents) || cents < 0) return { price: 0, commissionRate: COMMISSION_RATE, commissionAmount: 0, supplierPayout: 0 };
  const commissionCents = Math.round(cents * COMMISSION_RATE);
  return {
    price: cents / 100,
    commissionRate: COMMISSION_RATE,
    commissionAmount: commissionCents / 100,
    supplierPayout: (cents - commissionCents) / 100,
  };
}

// Delivery fare (Jayson chose 2026-12-21): supplier books SG Delivery
// himself, then records the fare on the order. Fare is deducted from the
// supplier payout only: payout = 90% - delivery fare. Company commission
// (10%) is unchanged. supplierPayoutGross keeps the original 90% so
// editing the fare again never deducts twice; supplierPayout is the net.
function payoutBreakdown(d) {
  const fareCents = Math.round(Number((d && d.deliveryFare) || 0) * 100);
  const grossCents = d && d.supplierPayoutGross != null
    ? Math.round(Number(d.supplierPayoutGross || 0) * 100)
    : Math.round(Number((d && d.supplierPayout) || 0) * 100) + fareCents;
  return {
    deliveryFare: fareCents / 100,
    supplierPayoutGross: grossCents / 100,
    supplierPayout: (grossCents - fareCents) / 100,
  };
}
function parseDeliveryFare(v) {
  if (typeof v === 'boolean' || v === null || v === '' || Array.isArray(v)) {
    throw new Error('Delivery fare must be an amount like 18.53.');
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 10000) {
    throw new Error('Delivery fare must be between S$0 and S$10,000.');
  }
  return Math.round(n * 100) / 100;
}

function serverKey() {
  const secret = (process.env.SUPABASE_SECRET_KEY || '').trim();
  if (secret) return { key: secret, mode: 'secret' };
  const pub = (process.env.SUPABASE_PUBLISHABLE_KEY || '').trim();
  if (pub && pub.indexOf('sb_secret_') !== 0) return { key: pub, mode: 'publishable' };
  return { key: '', mode: 'none' };
}

async function sb(pathname, method, body) {
  const { key } = serverKey();
  if (!key) throw new Error('Server database key is not set in Render yet.');
  const r = await fetch(SUPABASE_URL + '/rest/v1/' + pathname, {
    method,
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  if (!r.ok) {
    const msg = (json && (json.message || json.hint)) || ('Request failed (' + r.status + ')');
    const err = new Error(msg);
    err.status = r.status;
    err.code = json && json.code;
    throw err;
  }
  return json;
}

// Order item photos (2026-12-21, Jayson): thumbnail beside each order
// item. Product photo first (supplier uploaded), then the same
// supplier-approved photo overrides by exact product name used on
// liquor.html, else no image and the pages show the category box.
const PRODUCT_IMAGE_OVERRIDES = {
  'the dalmore 12yrs sherry cask 700ml': 'https://cdn.shopify.com/s/files/1/0646/4762/6918/files/23_f0aa9bef-94a9-473a-85ce-42657ffa9cee.webp?v=1794902263',
  'jura 12yrs 700ml': 'https://theliquidcollection.com/cdn/shop/files/260_68eab511-2e44-44bf-a353-9ca7c9f1237b.webp?v=1795402379&width=800',
  'tamnavulin double cask 700ml': 'https://assets.superliquor.co.nz/thumbs/0016379_550.png',
  'shackleton blended malt 700ml': 'https://cdn.shopify.com/s/files/1/0667/3711/1320/files/Mackinlay_sShackleton700ml.png?v=1757051237&width=800',
  'whyte & mackay blended scotch 700ml': 'https://theliquidcollection.com/cdn/shop/files/wm-1.webp?v=1752051602&width=800',
  'emperador light brandy 750ml': 'https://cdn.tatlerasia.com/tatlerasia/i/2022/06/28173915-emperador_cover_611x1500.jpg',
  'the bar premium dry gin 750ml': 'https://s3.ap-south-1.amazonaws.com/catalog-india.citydrinks.com/products/2a8fc80d-eaa7-409e-97f2-483ee105e9a5.webp',
  'nordes atlantic galician gin 700ml': 'https://theliquidcollection.com/cdn/shop/files/NG.webp?v=1750925618&width=800',
  'duck hunter marlborough sauvignon blanc 750ml': 'https://theliquidcollection.com/cdn/shop/files/DuckHunterMarlboroughSauvignonBlanc-75cl.webp?v=1777974717&width=800',
  'kangaroo ridge chardonnay 750ml': 'https://theliquidcollection.com/cdn/shop/files/kangarooridgechardonaat.jpg?v=1778225726&width=800',
  'chateau tanunda grand barossa riesling 750ml': 'https://theliquidcollection.com/cdn/shop/files/ChateauTanundaGrandBarossaRiesling.jpg?v=1778224924&width=800',  'the dalmore 15yrs 700ml': 'https://liquorlibrary.co.nz/cdn/shop/files/92834_Image1.jpg?v=1743490407&width=800',
  'the dalmore 18yrs 700ml': 'https://zyn.ca/cdn/shop/files/158160-Dalmore-18-Year-Old_5000x.jpg?v=1735366815',
  'the dalmore portwood reserve 700ml': 'https://citydrinks.gr/wp-content/uploads/2023/12/DALMORE-PORTWOOD-700ML.jpg',
  'the dalmore cigar malt reserve 700ml': 'https://www.thedalmore.com/media/yfehqr4f/large-dcmr_2023_gm_700_front-bottle_no-shadow.png?width=960&height=1200&v=1db189a357ce790',
  'the dalmore king alexander iii 700ml': 'https://cdn11.bigcommerce.com/s-8yilzmynj8/images/stencil/500x659/products/5974/27452/BB1A3630__76786.1758052617.1280.1280__60801.1760562552.jpg?c=1',
  'the dalmore 21yrs 700ml': 'https://paneco-sg-moonshine-production.s3.ap-southeast-1.amazonaws.com/to5kxughuc038lxnweickp07ppjj',
  'the dalmore 25yrs 700ml': 'https://kentstreetcellars.co.nz/cdn/shop/files/dalmore-25-year-old-main_1200x1200.jpg?v=1709266496',
  'the dalmore 30yrs 700ml': 'https://www.paulsliquor.com.au/cdn/shop/files/7350_1000x.jpg?v=1702007516',
  'the dalmore 40yrs 700ml': 'https://thedrinksociety.com.au/cdn/shop/products/tds-dalmore-40-3_720x.jpg?v=1589717056',
  'the dalmore 45yrs 700ml': 'https://www.thewhiskyexchange.com/cdn-cgi/image/fit=scale-down,width=700,metadata=none,format=webp/media/rtwe/uploads/product/large/8294.jpg',
  'jura 12yrs sherry cask 700ml': 'https://goldenfull.shop/cdn/shop/files/12_ca546f8f-c31f-4a76-a51c-e4c28aa25afb.png?v=1701588906&width=1946',
  'jura 18yrs 700ml': 'https://www.imigrantesbebidas.com.br/bebida/images/products/full/13138-whisky-jura-18-anos-single-malt-700ml.jpg',
  'jura 21yrs tide 700ml': 'https://oakandorigin.com.au/cdn/shop/files/jura-21-year-old-tide-single-malt-scotch-whisky-700ml.png?crop=center&height=840&v=1773791762&width=840',
  'jura sevenwood 700ml': 'https://www.imigrantesbebidas.com.br/bebida/images/products/full/13136-whisky-jura-seven-wood-single-malt-700ml.jpg',
  'tamnavulin sherry cask 700ml': 'https://whiskyfass.de/media/image/product/3284/lg/tamnavulin-sherry-cask-edition-07-liter.jpg',
  'the bar lime gin 750ml': 'https://d2j6dbq0eux0bg.cloudfront.net/images/17197054/2931372759.jpg',
  'the bar pink gin 750ml': 'https://brewscanner.ae/wp-content/uploads/2024/03/THE-BAR-PINK-GIN_11-premiumcellars.ae_.xlsx_PD-12521.png',
  'duck hunter marlborough pinot noir 750ml': 'https://www.hancocks.co.nz/images/v6/bottles/16129.png',
  'kangaroo ridge shiraz 750ml': 'https://www.winesale.co.nz/assets/full/CHW00036.jpg?20221019193123',
  'kangaroo ridge cabernet sauvignon 750ml': 'https://www.globaldrinks.com.tw/UserFiles/pd_img/I1448.jpg',
  'kangaroo ridge merlot 750ml': 'https://www.winesale.co.nz/assets/full/CHW00037.jpg?20230621133328',
  'chateau tanunda grand barossa shiraz 750ml': 'https://www.costco.co.uk/medias/sys_master/images/h34/h67/67536611573790.jpg',
  'chateau tanunda grand barossa chardonnay 750ml': 'https://media.nicks.com.au/products/6cba663f/2022-chateau-tanunda-grand-barossa-chardonnay.jpg',
  'chateau tanunda the chateau cabernet sauvignon single vineyard 750ml': 'https://winepilot.com/wp-content/uploads/2021/10/The-Chateau-Single-Vineyard-Cabernet-Sauvignon-scaled.jpg',
  'saurus sauvignon blanc 750ml': 'https://cdn.dooca.store/4574/products/0uiflqnqtejvkn0k8jz3ljjoq1rja47trtuo_620x620+fill_ffffff.png?v=1724983390',
  'saurus malbec 750ml': 'https://images.tcdn.com.br/img/img_prod/1224045/vinho_tinto_malbec_saurus_750ml_4373_1_710d6f06f42389382f298486d3e312b7.jpg',
  'saurus cabernet sauvignon 750ml': 'https://alpiste.co.cr/wp-content/uploads/2021/12/Cabernet-Sauvignon-Saurus-750-Ml-1024x1024.png',
  'saurus select malbec 750ml': 'https://familiaschroeder.com/arg/wp-content/uploads/2020/04/Saurus_Select_Malbec1.jpg',
  'champagne carbon brut 750ml': 'https://cdn.shopify.com/s/files/1/0630/8580/5780/products/CarbonBrutReflectionNV.png?v=1654782429',
  'champagne carbon brut magnum 1500ml': 'https://emperorchampagne.com.au/cdn/shop/products/ChampagneCARBONBrutNVMagnum1.5LFront.jpg?v=1655859796&width=1445',
  'champagne carbon rose 750ml': 'https://www.drinksandware.com/images/carbonrose.jpg',
  'champagne carbon rose magnum 1500ml': 'https://s3.eu-west-2.amazonaws.com/mentta/producto/carbon-fiber-fibra-de-carbono-rose-champagne-botella-magnum-1-5-l-espumoso-rosado.jpg',
  'champagne beau joie brut (lumi) 750ml': 'https://whiskyandwhiskey.com/cdn/shop/files/beau-joie-special-cuvee-brut-lumin-750ml_627ec2d9-1e19-437a-920c-dcfefee0cceb.jpg?v=1761424465&width=1200',
  'champagne beau joie demi sec (lumi) 750ml': 'https://caccialupimarco.es/wp-content/uploads/2025/08/beau-joie-demi-sec-producto.jpg',
  'champagne beau joie rose copper 750ml': 'https://img.thewhiskyexchange.com/540/champ_bea2.jpg',
};
function safeImageUrl(u) {
  const t = String(u || '').trim();
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(t)) return '';
  try { return new URL(t).toString(); } catch (e) { return ''; }
}
function productImageFor(source, name) {
  const o = source || {};
  const cand = (Array.isArray(o.image_urls) && o.image_urls[0]) || o.image_url ||
    o.image || (Array.isArray(o.images) && o.images[0]) || '';
  return safeImageUrl(cand) ||
    PRODUCT_IMAGE_OVERRIDES[String(name || o.name || o.product || '').trim().toLowerCase()] || '';
}
// Enrich saved order items with image/category/brand for thumbnails.
// productRows = this supplier's current products (old orders saved
// before image/category were stamped still get them by id or name).
function enrichOrderItems(d, productRows) {
  const byId = new Map(), byName = new Map();
  (productRows || []).forEach((r) => {
    if (!r) return;
    if (r.id) byId.set(String(r.id), r);
    if (r.name) byName.set(String(r.name).trim().toLowerCase(), r);
  });
  let items = Array.isArray(d.items) ? d.items : [];
  if (!items.length && d.product) {
    const qty = Number(d.qty || d.bottles || 1) || 1;
    const total = Number(d.total || d.price || 0);
    items = [{
      productId: d.productId || '', rawId: String(d.productId || '').replace(/^supplier-/, ''),
      name: d.product, product: d.product, qty,
      unitPrice: qty ? Math.round((total / qty) * 100) / 100 : total, lineTotal: total,
      image: d.image || '', category: d.category || '', brand: d.brand || '',
    }];
  }
  return items.map((it) => {
    const item = Object.assign({}, it || {});
    const rawId = String(item.rawId || item.productId || item.id || '').replace(/^supplier-/, '');
    const name = item.name || item.product || '';
    const row = byId.get(rawId) || byName.get(String(name).trim().toLowerCase()) || null;
    item.name = name || (row && row.name) || '';
    item.category = item.category || (row && row.category) || '';
    item.brand = item.brand || (row && row.brand) || '';
    // Database product photo / override wins over any stored client URL.
    item.image = productImageFor(row, item.name) || safeImageUrl(item.image) ||
      PRODUCT_IMAGE_OVERRIDES[String(item.name).trim().toLowerCase()] || '';
    return item;
  });
}

// Stamp commission on a supplier order record, server-side only.
// Client-sent commission/payout/supplier fields are stripped and replaced.
// When the order carries a supplier product id (supplier-<uuid>, sent by
// current checkout), the price, supplier id and shop name are taken from
// the database product row, so a client cannot fake a lower price or a
// different commission. Built-in (non-supplier) products get zero
// commission fields. Old cached clients without a product id get a stamp
// computed from the sent price, marked commissionVerified:false.
async function stampSupplierOrder(value) {
  const v = Object.assign({}, value);
  delete v.commissionRate; delete v.commissionAmount; delete v.supplierPayout;
  delete v.commissionVerified; delete v.isSupplierProduct;
  delete v.deliveryFare; delete v.supplierPayoutGross;
  delete v.image; delete v.category; delete v.brand;
  const pid = String(v.productId || '');
  const m = pid.match(/^supplier-([0-9a-fA-F-]{36})$/);
  if (m) {
    let row = null;
    try {
      const rows = await sb('paylater_supplier_items?select=*&id=eq.' + encodeURIComponent(m[1]), 'GET');
      row = rows && rows[0];
    } catch (e) { row = null; }
    if (row) {
      const split = commissionSplit(row.price);
      v.isSupplierProduct = true;
      v.commissionVerified = true;
      v.supplierId = row.supplier_id;
      v.supplierName = row.supplier_name || '';
      v.product = row.name;
      v.category = row.category || '';
      v.brand = row.brand || '';
      v.image = productImageFor(row, row.name);
      if (!Array.isArray(v.items) || !v.items.length) {
        v.items = [{ productId: 'supplier-' + row.id, rawId: row.id, name: row.name, product: row.name,
          qty: Number(v.qty || 1) || 1, unitPrice: split.price, lineTotal: split.price,
          category: v.category, brand: v.brand, image: v.image }];
      }
      v.price = split.price;
      v.commissionRate = split.commissionRate;
      v.commissionAmount = split.commissionAmount;
      v.supplierPayout = split.supplierPayout;
      v.supplierPayoutGross = split.supplierPayout;
      v.deliveryFare = 0;
      v.payoutStatus = 'Pending manual payout';
      return v;
    }
    // Product id claims supplier but row not found: do not trust client.
    v.isSupplierProduct = true;
    v.commissionVerified = false;
    delete v.supplierId; delete v.supplierName;
    const split = commissionSplit(v.price);
    v.price = split.price;
    v.commissionRate = split.commissionRate;
    v.commissionAmount = split.commissionAmount;
    v.supplierPayout = split.supplierPayout;
      v.supplierPayoutGross = split.supplierPayout;
      v.deliveryFare = 0;
    v.payoutStatus = 'Pending manual payout';
    return v;
  }
  if (pid) {
    // Built-in catalogue product: no supplier, no commission.
    v.isSupplierProduct = false;
    v.commissionVerified = true;
    delete v.supplierId; delete v.supplierName;
    v.commissionRate = 0;
    v.commissionAmount = 0;
    v.supplierPayout = 0;
    v.supplierPayoutGross = 0;
    v.deliveryFare = 0;
    return v;
  }
  const split = commissionSplit(v.price);
  v.isSupplierProduct = true;
  v.commissionVerified = false;
  delete v.supplierId; delete v.supplierName;
  v.price = split.price;
  v.commissionRate = split.commissionRate;
  v.commissionAmount = split.commissionAmount;
  v.supplierPayout = split.supplierPayout;
      v.supplierPayoutGross = split.supplierPayout;
      v.deliveryFare = 0;
  v.payoutStatus = 'Pending manual payout';
  return v;
}

async function handleRecords(payload) {
  const action = payload && payload.action;
  const collection = payload && payload.collection;
  if (!ACTIONS.includes(action)) throw new Error('Unsupported action: ' + action);
  const table = TABLES[collection];
  if (!table) throw new Error('Unknown collection: ' + collection);

  if (action === 'records.list') {
    const rows = await sb(table + '?select=id,data,created_at&order=created_at.desc', 'GET');
    return { records: rows.map((x) => ({ id: x.id, value: x.data, created_at: x.created_at })) };
  }
  const value = payload.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('A record value object is required.');
  }
  if (action === 'records.create') {
    const data = collection === 'supplier_orders' ? await stampSupplierOrder(value) : value;
    const created = await sb(table, 'POST', { data });
    const c = created[0];
    return { id: c.id, value: c.data, created_at: c.created_at };
  }
  // records.replace
  const id = String(payload.id || '');
  if (!/^[0-9a-fA-F-]{36}$/.test(id)) throw new Error('A valid record id is required.');
  let data = value;
  if (collection === 'supplier_orders') {
    // Status updates (Shipped/Delivered) must not rewrite money fields:
    // preserve the server-stamped commission/supplier/price from the
    // existing record, ignore whatever the client sends for them.
    try {
      const rows = await sb(table + '?select=id,data&id=eq.' + encodeURIComponent(id), 'GET');
      const old = rows && rows[0] && rows[0].data;
      if (old) {
        data = Object.assign({}, value);
        ['isSupplierProduct', 'commissionVerified', 'commissionRate', 'commissionAmount',
         'supplierPayout', 'supplierPayoutGross', 'deliveryFare', 'supplierId', 'supplierName', 'productId', 'product', 'price',
         'payoutStatus', 'image', 'category', 'brand', 'items', 'subtotal', 'itemsSubtotal', 'deliveryFee', 'customerDeliveryFee', 'freeDelivery', 'freeDeliveryFrom', 'deliveryNote', 'total', 'weeklyAmount', 'paymentMethod', 'paymentNote', 'paymentStatus', 'paidAt', 'hitpayPaymentRequestId', 'hitpayPaymentId', 'hitpayReference', 'refundStatus', 'refundId', 'refundAmount', 'refundedAt'].forEach((k) => {
          if (k in old) data[k] = old[k]; else delete data[k];
        });
      } else {
        data = await stampSupplierOrder(value);
      }
    } catch (e) {
      if (isMissingTable(e)) throw e;
      data = await stampSupplierOrder(value);
    }
  }
  const upd = await sb(table + '?id=eq.' + encodeURIComponent(id), 'PATCH', { data });
  if (!upd || !upd[0]) throw new Error('Record not found.');
  const u = upd[0];
  return { id: u.id, value: u.data, created_at: u.created_at };
}


// ---------------------------------------------------------------------------
// Supplier portal (2026-12-20): supplier sign-up/login, add product DIRECT
// to shop (Jayson chose no admin approval), edit/delete own products only.
// Tables: paylater_suppliers, paylater_supplier_items (SQL prepared for
// Jayson to approve/run; RLS on, zero policies, server secret key only).
// Until tables exist every supplier endpoint degrades to setup-pending and
// the customer shop keeps working with the built-in catalogue only.
const SUPPLIERS = 'paylater_suppliers';
const SUPPLIER_ITEMS = 'paylater_supplier_items';
const rateBuckets = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const arr = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) return false;
  arr.push(now); rateBuckets.set(key, arr); return true;
}
function isMissingTable(e) {
  return e && (e.code === 'PGRST205' || e.code === '42P01' ||
    /could not find the table|relation .* does not exist/i.test(e.message || ''));
}
function isMissingColumn(e) {
  return e && (e.code === 'PGRST204' || e.code === '42703' ||
    /(image_urls|bank_name|bank_account_holder|bank_account_number|office_phone|contact_person_name|contact_person_phone).*(column|schema cache)|column .*(image_urls|bank_name|bank_account_holder|bank_account_number|office_phone|contact_person_name|contact_person_phone).*does not exist/i.test(e.message || ''));
}
// Before Jayson runs the image_urls column SQL, save main photo only
// (image_url) instead of failing; extra photos start saving after SQL.
async function writeItem(pathname, method, data) {
  try { return await sb(pathname, method, data); }
  catch (e) {
    if (isMissingColumn(e) && 'image_urls' in data) {
      const copy = Object.assign({}, data); delete copy.image_urls;
      return await sb(pathname, method, copy);
    }
    throw e;
  }
}
function setupPending(res) {
  sendJson(res, 503, { error: 'Supplier portal setup pending. Please try again later.', setupPending: true });
}
function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
function validateProduct(body) {
  const name = cleanText(body.name, 120);
  const brand = cleanText(body.brand, 60);
  const category = cleanText(body.category, 60) || 'Supplier';
  const description = cleanText(body.description, 600);
  const price = Math.round(Number(body.price) * 100) / 100;
  const stock = Number(body.stock == null ? 1 : body.stock);
  const MAX_PHOTOS = 6;
  let rawUrls = [];
  if (Array.isArray(body.imageUrls)) rawUrls = body.imageUrls;
  else if (body.imageUrl) rawUrls = [body.imageUrl];
  if (rawUrls.length > MAX_PHOTOS) throw new Error('Maximum 6 photos per product.');
  const imageUrls = [];
  for (const raw of rawUrls) {
    let u0 = cleanText(raw, 500);
    if (!u0) continue;
    let u; try { u = new URL(u0); } catch (e) { throw new Error('Photo URL is not valid.'); }
    const ownPhoto = u0.startsWith(SUPABASE_URL + '/storage/v1/object/public/supplier-photos/');
    if (u.protocol !== 'https:' && !ownPhoto) throw new Error('Photo URL must start with https://');
    const clean = u.toString();
    if (!imageUrls.includes(clean)) imageUrls.push(clean);
  }
  if (imageUrls.length > MAX_PHOTOS) throw new Error('Maximum 6 photos per product.');
  if (name.length < 2) throw new Error('Product name is required.');
  if (!Number.isFinite(price) || price < 1 || price > 100000) throw new Error('Price must be between S$1 and S$100,000.');
  if (!Number.isInteger(stock) || stock < 0 || stock > 100000) throw new Error('Stock must be a whole number 0 to 100,000.');
  // First photo is the main shop photo (image_url kept for compatibility).
  return { name, brand, category, description, price, stock, image_url: imageUrls[0] || null, image_urls: imageUrls };
}
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}
function verifyPassword(password, stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 2) return false;
  const calc = crypto.scryptSync(password, parts[0], 64);
  const orig = Buffer.from(parts[1], 'hex');
  return calc.length === orig.length && crypto.timingSafeEqual(calc, orig);
}
function sessionSecret() {
  const explicit = (process.env.SUPPLIER_SESSION_SECRET || '').trim();
  if (explicit) return explicit;
  const { key } = serverKey();
  // Derived server-side only; the database key itself is never exposed.
  return crypto.createHash('sha256').update('paylater-supplier-session:' + key).digest('hex');
}
function supplierAddressOf(row) {
  const r=row||{};
  return { address: r.address||'', postal: r.postal||'', unit: r.unit||'' };
}
// Supplier wallet bank account (2026-12-21, Jayson): bank name / account
// holder / account number saved on the supplier profile (columns added
// by SQL Jayson runs himself). The full account number is NEVER sent
// back to the browser — only a masked ****1234 display.
function maskBankAccount(v) {
  const a = String(v || '').replace(/[\s-]/g, '');
  if (!a) return '';
  return '****' + a.slice(-4);
}
function supplierBankOf(row) {
  const r = row || {};
  return {
    bankName: r.bank_name || r.bankName || '',
    bankAccountHolder: r.bank_account_holder || r.bankAccountHolder || '',
    bankAccountMasked: maskBankAccount(r.bank_account_number || r.bankAccountNumber || ''),
  };
}
function validateSupplierBank(body) {
  const bankName = cleanText(body && body.bankName, 80);
  const holder = cleanText(body && body.bankAccountHolder, 100);
  const account = cleanText(body && body.bankAccountNumber, 60).replace(/[\s-]/g, '').toUpperCase();
  if (bankName.length < 2) throw new Error('Bank name is required.');
  if (holder.length < 2) throw new Error('Bank account holder name is required.');
  if (!/^[A-Z0-9]{6,34}$/.test(account)) throw new Error('Bank account number must be 6 to 34 letters/numbers.');
  return { bank_name: bankName, bank_account_holder: holder, bank_account_number: account };
}
function supplierContactOf(row) {
  const r=row||{};
  return { officePhone:r.office_phone||r.officePhone||'',
    contactPersonName:r.contact_person_name||r.contactPersonName||'',
    contactPersonPhone:r.contact_person_phone||r.contactPersonPhone||'' };
}
function cleanPhone(v) { return cleanText(v,30).replace(/[^0-9+]/g,'').replace(/(?!^)\+/g,''); }
function validPhone(v) { const d=String(v||'').replace(/\D/g,''); return d.length>=8&&d.length<=15; }
function validateSupplierContact(body) {
  const officePhone=cleanPhone(body&&body.officePhone);
  const contactPersonName=cleanText(body&&body.contactPersonName,100);
  const contactPersonPhone=cleanPhone(body&&body.contactPersonPhone);
  if(!validPhone(officePhone)) throw new Error('Office contact number is required (at least 8 digits).');
  if(contactPersonName.length<2) throw new Error('Contact person name is required.');
  if(!validPhone(contactPersonPhone)) throw new Error('Contact person HP number is required (at least 8 digits).');
  return { office_phone:officePhone, contact_person_name:contactPersonName, contact_person_phone:contactPersonPhone };
}
function publicSupplier(row) {
  const a=supplierAddressOf(row);
  const b=supplierBankOf(row);
  const c=supplierContactOf(row);
  const addressComplete=!!(a.address && /^\d{6}$/.test(a.postal));
  return { id: row.id, email: row.email, shopName: row.shop_name||row.shopName||'',
    supplierName: row.shop_name||row.shopName||'',
    address:a.address, postal:a.postal, unit:a.unit,
    addressComplete,
    officePhone:c.officePhone, contactPersonName:c.contactPersonName,
    contactPersonPhone:c.contactPersonPhone,
    profileComplete: !!((row.shop_name||row.shopName)&&row.email&&addressComplete&&validPhone(c.officePhone)&&c.contactPersonName&&validPhone(c.contactPersonPhone)),
    bankName:b.bankName, bankAccountHolder:b.bankAccountHolder,
    bankAccountMasked:b.bankAccountMasked,
    bankComplete: !!(b.bankName && b.bankAccountHolder && b.bankAccountMasked) };
}
function validateSupplierAddress(body) {
  const address=cleanText(body&&body.address,300);
  const postal=cleanText(body&&body.postal,10).replace(/\s/g,'');
  const unit=cleanText(body&&body.unit,40);
  if(address.length<5) throw new Error('Supplier address is required.');
  if(!/^\d{6}$/.test(postal)) throw new Error('Postal code must be 6 digits.');
  return { address, postal, unit };
}
function makeToken(supplier) {
  const payload = Buffer.from(JSON.stringify({
    sub: supplier.id, email: supplier.email, shopName: supplier.shop_name,
    address: supplier.address||'', postal: supplier.postal||'', unit: supplier.unit||'', officePhone: supplier.office_phone||'', contactPersonName: supplier.contact_person_name||'', contactPersonPhone: supplier.contact_person_phone||'',
    exp: Math.floor(Date.now() / 1000) + 7 * 24 * 3600,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function readToken(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expect = crypto.createHmac('sha256', sessionSecret()).update(parts[0]).digest('base64url');
  const a = Buffer.from(parts[1]); const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (!payload.sub || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (e) { return null; }
}
function publicItem(row) {
  const split = commissionSplit(row.price);
  return {
    id: 'supplier-' + row.id, rawId: row.id, supplierId: row.supplier_id,
    supplierName: row.supplier_name || '', name: row.name, brand: row.brand || '',
    category: row.category || 'Supplier', description: row.description || '',
    price: split.price, stock: row.stock,
    commissionRate: split.commissionRate,
    commissionAmount: split.commissionAmount,
    supplierPayout: split.supplierPayout,
    image: (Array.isArray(row.image_urls) && row.image_urls[0]) || row.image_url || null,
    images: (Array.isArray(row.image_urls) && row.image_urls.length ? row.image_urls.slice(0, 6) : (row.image_url ? [row.image_url] : [])),
    created_at: row.created_at,
  };
}

// --- Supplier photo upload (2026-12-20): phone gallery/camera photo,
// resized/compressed in the browser, stored in Supabase Storage bucket
// 'supplier-photos' (public READ only; writes only from this server with
// the secret key, no storage policies for anon/authenticated).
// Bucket SQL prepared for Jayson to approve/run; until it exists upload
// returns setup-pending and photo URL still works, shop unaffected.
const PHOTO_BUCKET = 'supplier-photos';
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
function photoPublicUrl(objectPath) {
  return SUPABASE_URL + '/storage/v1/object/public/' + PHOTO_BUCKET + '/' + objectPath;
}
async function storageRequest(method, objectPath, buffer, contentType) {
  const { key } = serverKey();
  if (!key) throw new Error('Server database key is not set in Render yet.');
  const r = await fetch(SUPABASE_URL + '/storage/v1/object/' + PHOTO_BUCKET + '/' + objectPath, {
    method,
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      ...(buffer ? { 'Content-Type': contentType, 'x-upsert': 'false', 'Cache-Control': '31536000' } : {}),
    },
    body: buffer || undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  if (!r.ok) {
    const msg = (json && (json.message || json.error)) || ('Storage request failed (' + r.status + ')');
    const err = new Error(msg);
    err.status = r.status;
    err.code = json && (json.error || json.code);
    throw err;
  }
  return json;
}
function isMissingBucket(e) {
  return e && (e.status === 404 || e.code === 'Bucket not found' ||
    /bucket not found/i.test(e.message || ''));
}
function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', type: 'image/jpeg' };
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: 'png', type: 'image/png' };
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return { ext: 'webp', type: 'image/webp' };
  return null;
}
async function handlePhotoUpload(req, res, auth, body) {
  if (!rateLimit('upload:' + auth.sub, 120, 3600 * 1000)) { sendJson(res, 429, { error: 'Too many photo uploads. Try again later.' }); return; }
  // Client sends { dataBase64 } after resizing to max 1200px JPEG.
  // Filename is never accepted or used.
  const b64 = String((body && body.dataBase64) || '').replace(/^data:image\/[a-z+]+;base64,/i, '');
  if (!b64 || b64.length > Math.ceil(MAX_PHOTO_BYTES * 4 / 3) + 1024) {
    sendJson(res, 400, { error: 'Photo is too large. Please choose a smaller photo.' }); return;
  }
  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch (e) { buf = Buffer.alloc(0); }
  if (!buf.length || buf.length > MAX_PHOTO_BYTES) {
    sendJson(res, 400, { error: 'Photo is too large. Please choose a smaller photo.' }); return;
  }
  const kind = sniffImage(buf);
  if (!kind) { sendJson(res, 400, { error: 'Photo must be JPG, PNG or WebP.' }); return; }
  if (!/^[0-9a-fA-F-]{36}$/.test(auth.sub)) { sendJson(res, 401, { error: 'Please log in again.' }); return; }
  const objectPath = auth.sub + '/' + crypto.randomUUID() + '.' + kind.ext;
  try {
    await storageRequest('POST', objectPath, buf, kind.type);
  } catch (e) {
    if (isMissingBucket(e)) {
      sendJson(res, 503, { error: 'Photo upload setup pending. Please use a photo URL for now, or try again later.', setupPending: true, photoSetupPending: true });
      return;
    }
    throw e;
  }
  sendJson(res, 200, { imageUrl: photoPublicUrl(objectPath), path: objectPath });
}
async function deleteStoredPhoto(imageUrl, supplierId) {
  // Best effort only; never blocks product delete.
  try {
    const prefix = photoPublicUrl(supplierId + '/');
    if (!imageUrl || !String(imageUrl).startsWith(prefix)) return;
    const objectPath = String(imageUrl).slice(photoPublicUrl('').length);
    if (!/^[0-9a-fA-F-]{36}\/[0-9a-fA-F-]{36}\.(jpg|png|webp)$/.test(objectPath)) return;
    await storageRequest('DELETE', objectPath, null, null);
  } catch (e) { /* orphan photo is harmless; product delete already done */ }
}

async function deleteStoredPhotos(row, supplierId) {
  const urls = new Set();
  if (row && Array.isArray(row.image_urls)) row.image_urls.forEach((u) => urls.add(u));
  if (row && row.image_url) urls.add(row.image_url);
  for (const u of urls) await deleteStoredPhoto(u, supplierId);
}
let shopCache = { at: 0, items: [] };
async function supplierShopItems() {
  if (Date.now() - shopCache.at < 20000) return shopCache.items;
  try {
    const rows = await sb(SUPPLIER_ITEMS + '?select=*&order=created_at.desc&limit=200', 'GET');
    shopCache = { at: Date.now(), items: (rows || []).map(publicItem) };
  } catch (e) {
    shopCache = { at: Date.now(), items: [] }; // missing table etc: shop still works
  }
  return shopCache.items;
}

// --- Liquor orders (2026-12-21): customer order enquiry from liquor.html
// is SAVED server-side and shown to the supplier in supplier.html
// (My orders + new-order badge, polling). Before this it was email-only,
// so the supplier page never saw the order. Orders reuse
// paylater_supplier_orders (jsonb data, type 'liquor_enquiry',
// status 'new'); supplier id, product name and price are always taken
// from the database product row, never from the client, so a customer
// cannot fake a lower total or send the order to another supplier.
// Cart items from different suppliers become one order per supplier.
// Until Jayson runs the supplier-orders SQL, POST returns
// setupPending and liquor.html falls back to the email enquiry.
const SUPPLIER_ORDERS = 'paylater_supplier_orders';
// --- HitPay card payment + auto refund (2026-12-22, Jayson) ---
// Card = customer pays the FULL order total now on HitPay hosted
// checkout (even on a BNPL-mode enquiry: weekly card collection is not
// built, so card never pretends to be instalments). The order is NOT
// paid until this server verifies with HitPay itself (webhook and/or
// return check both re-GET the payment request and match amount +
// reference). No key in Render env (HITPAY_API_KEY) = card honestly
// not ready, no order saved, no fake paid. Supplier cancelling a
// PAID card order refunds that order's total to the customer card via
// POST /v1/refund first (stable Idempotency-Key per order, so a retry
// cannot refund twice); if the refund fails the order is NOT cancelled.
function hitpayKey() {
  return (process.env.HITPAY_API_KEY || process.env.HITPAY_BUSINESS_API_KEY || '').trim();
}
function hitpayBase() {
  return (process.env.HITPAY_API_BASE || 'https://api.hit-pay.com/v1').replace(/\/$/, '');
}
async function hitpayRequest(method, pathname, opts) {
  const o = opts || {};
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const headers = { 'X-BUSINESS-API-KEY': hitpayKey(), 'X-Requested-With': 'XMLHttpRequest' };
    let body;
    if (o.form) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = o.form.toString(); }
    else if (o.json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.json); }
    Object.assign(headers, o.headers || {});
    const r = await fetch(hitpayBase() + pathname, { method, headers, body, signal: ctl.signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) {}
    return { status: r.status, data: json };
  } finally { clearTimeout(timer); }
}
function hitpayPaymentIdFrom(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const direct = obj.payment_id || obj.paymentId || '';
  if (direct) return String(direct);
  const arr = obj.payments || obj.charges || [];
  if (Array.isArray(arr)) {
    for (const x of arr) {
      const id = x && (x.id || x.payment_id);
      if (id) return String(id);
    }
  }
  if (obj.payment && obj.payment.id) return String(obj.payment.id);
  return '';
}
async function patchOrderData(id, data) {
  const upd = await sb(SUPPLIER_ORDERS + '?id=eq.' + encodeURIComponent(id), 'PATCH', { data });
  if (!upd || !upd[0]) throw new Error('Order not found.');
  return upd[0];
}
// Refund one paid card order in full. Idempotent: already-refunded is a
// no-op, and the Idempotency-Key is stable per order so HitPay itself
// dedupes a retry. Throws on failure (caller must not cancel then).
async function refundPaidCardOrder(row) {
  const d = Object.assign({}, row.data || {});
  if (d.refundStatus === 'succeeded' || d.paymentStatus === 'refunded') {
    return { duplicate: true, data: d };
  }
  if (d.paymentMethod !== 'card' || d.paymentStatus !== 'paid') {
    return { duplicate: false, notPaid: true, data: d };
  }
  if (!hitpayKey()) throw new Error('HitPay key is not set in Render (HITPAY_API_KEY), so the card refund cannot run.');
  let paymentId = String(d.hitpayPaymentId || '');
  if (!paymentId && d.hitpayPaymentRequestId) {
    const check = await hitpayRequest('GET', '/payment-requests/' + encodeURIComponent(d.hitpayPaymentRequestId));
    if (check.status >= 200 && check.status < 300) paymentId = hitpayPaymentIdFrom(check.data);
  }
  if (!paymentId) throw new Error('HitPay payment id is missing for this order, so auto refund cannot run. Refund manually in HitPay dashboard.');
  const amount = Math.round(Number(d.total || d.price || 0) * 100) / 100;
  if (!(amount > 0)) throw new Error('Refund amount is missing for this order.');
  const r = await hitpayRequest('POST', '/refund', {
    json: { amount, payment_id: paymentId },
    headers: { 'Idempotency-Key': 'paylater-liquor-refund-' + row.id },
  });
  if (r.status < 200 || r.status >= 300 || !r.data) {
    const msg = (r.data && (r.data.message || r.data.error)) || ('HitPay refund failed (' + r.status + ')');
    throw new Error(msg);
  }
  const rStatus = String(r.data.status || 'succeeded').toLowerCase();
  const done = ['succeeded', 'success', 'completed', 'refunded'].includes(rStatus);
  d.hitpayPaymentId = paymentId;
  d.refundId = String(r.data.id || '');
  d.refundAmount = amount;
  d.refundStatus = done ? 'succeeded' : rStatus;
  d.refundedAt = new Date().toISOString();
  d.paymentStatus = done ? 'refunded' : 'refund_pending';
  d.paymentNote = done
    ? 'Card REFUNDED via HitPay — S$' + amount.toFixed(2) + ' back to customer card. Driver do not collect cash.'
    : 'Card refund sent to HitPay (status: ' + rStatus + ') — S$' + amount.toFixed(2) + ' back to customer card. Driver do not collect cash.';
  const saved = await patchOrderData(row.id, d);
  return { duplicate: false, refundStatus: d.refundStatus, refundAmount: amount, data: saved.data };
}
// Verify a HitPay payment with HitPay itself and mark its order(s)
// paid. Used by the webhook and by the customer return check; the
// redirect/webhook payload alone is never trusted. Amount + reference
// must match the saved orders exactly. Safe to call repeatedly.
async function confirmHitpayPayment(ref, webhookPaymentId) {
  const key = cleanText(ref, 120);
  if (!key) { const e = new Error('Payment reference is required.'); e.status = 400; throw e; }
  let rows = await sb(SUPPLIER_ORDERS + '?select=id,data,created_at&data->>hitpayReference=eq.' + encodeURIComponent(key), 'GET');
  if (!rows || !rows.length) {
    rows = await sb(SUPPLIER_ORDERS + '?select=id,data,created_at&data->>hitpayPaymentRequestId=eq.' + encodeURIComponent(key), 'GET');
  }
  if (!rows || !rows.length) { const e = new Error('Payment order not found.'); e.status = 404; throw e; }
  const first = rows[0].data || {};
  const requestId = String(first.hitpayPaymentRequestId || '');
  const summary = (list) => list.map((r) => ({
    orderId: r.data.orderId || '', status: r.data.status || '',
    paymentStatus: r.data.paymentStatus || '', refundStatus: r.data.refundStatus || '',
  }));
  if (rows.every((r) => ['paid', 'refunded', 'refund_pending'].includes(r.data.paymentStatus))) {
    return { paid: true, duplicate: true, paymentStatus: first.paymentStatus, orders: summary(rows) };
  }
  if (!hitpayKey()) { const e = new Error('Card payment is not ready: HitPay key is not set in Render yet.'); e.status = 503; throw e; }
  if (!requestId) { const e = new Error('HitPay payment request is missing for this order.'); e.status = 409; throw e; }
  const check = await hitpayRequest('GET', '/payment-requests/' + encodeURIComponent(requestId));
  if (check.status < 200 || check.status >= 300 || !check.data) {
    const e = new Error('Could not verify payment with HitPay just now. Please try again.'); e.status = 502; throw e;
  }
  const hpStatus = String(check.data.status || '').toLowerCase();
  if (hpStatus !== 'completed') {
    return { paid: false, paymentStatus: 'pending_payment', hitpayStatus: hpStatus || 'pending', orders: summary(rows) };
  }
  const expectedCents = rows.reduce((sum, r) => sum + Math.round(Number(r.data.total || r.data.price || 0) * 100), 0);
  const paidCents = Math.round(Number(check.data.amount) * 100);
  if (!Number.isFinite(paidCents) || paidCents !== expectedCents) {
    const e = new Error('HitPay amount does not match this order, so it is not marked paid.'); e.status = 409; throw e;
  }
  const hpRef = String(check.data.reference_number || '');
  if (hpRef && hpRef !== String(first.hitpayReference || '')) {
    const e = new Error('HitPay reference does not match this order, so it is not marked paid.'); e.status = 409; throw e;
  }
  const paymentId = hitpayPaymentIdFrom(check.data) || String(webhookPaymentId || '');
  const out = [];
  for (const row of rows) {
    let d = Object.assign({}, row.data, {
      paymentStatus: 'paid', paidAt: new Date().toISOString(),
      hitpayPaymentId: paymentId || row.data.hitpayPaymentId || '',
      paymentNote: 'Card PAID via HitPay — driver DO NOT collect cash.',
    });
    let saved = await patchOrderData(row.id, d);
    // Paid after supplier already cancelled: refund straight back.
    if (saved.data.status === 'cancelled') {
      try { const rf = await refundPaidCardOrder(saved); saved = { id: row.id, data: rf.data }; }
      catch (e) {
        d = Object.assign({}, saved.data, { refundStatus: 'refund_failed', refundError: cleanText(e.message, 200) });
        saved = await patchOrderData(row.id, d);
      }
    }
    out.push(saved);
  }
  return { paid: true, duplicate: false, paymentStatus: out[0].data.paymentStatus, orders: summary(out) };
}
async function handleHitpayWebhook(req, res, raw) {
  try {
    const salt = (process.env.HITPAY_WEBHOOK_SALT || '').trim();
    if (salt) {
      const given = String(req.headers['hitpay-signature'] || '');
      const expect = crypto.createHmac('sha256', salt).update(raw).digest('hex');
      const a = Buffer.from(given); const b = Buffer.from(expect);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        sendJson(res, 401, { error: 'Invalid webhook signature.' }); return;
      }
    }
    let payload = {};
    try { payload = JSON.parse(raw.toString('utf8') || '{}'); }
    catch (e) { payload = Object.fromEntries(new URLSearchParams(raw.toString('utf8'))); }
    const ref = payload.reference_number || payload.reference || payload.payment_request_id || '';
    const status = String(payload.status || '').toLowerCase();
    if (!ref || (status && status !== 'completed')) { sendJson(res, 200, { ok: true, ignored: true }); return; }
    const result = await confirmHitpayPayment(ref, payload.payment_id || hitpayPaymentIdFrom(payload));
    sendJson(res, 200, Object.assign({ ok: true }, result));
  } catch (e) {
    sendJson(res, e.status && e.status >= 400 && e.status < 600 ? e.status : 502,
      { error: e.message || 'Webhook failed' });
  }
}

function liquorOrderId() {
  const d = new Date();
  const ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  return 'LIQ-' + ymd + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}
async function findSupplierItem(item) {
  const raw = String((item && (item.rawId || item.productId || item.id)) || '').replace(/^supplier-/, '');
  if (/^[0-9a-fA-F-]{36}$/.test(raw)) {
    const rows = await sb(SUPPLIER_ITEMS + '?select=*&id=eq.' + encodeURIComponent(raw), 'GET');
    if (rows && rows[0]) return rows[0];
  }
  // Old saved carts have name only: exact-name lookup.
  const name = cleanText(item && item.name, 120);
  if (name) {
    const rows = await sb(SUPPLIER_ITEMS + '?select=*&name=eq.' + encodeURIComponent(name), 'GET');
    if (rows && rows[0]) return rows[0];
  }
  return null;
}
async function handleLiquorOrder(req, res, body) {
  const ip = req.socket.remoteAddress || 'unknown';
  try {
    if (!rateLimit('liquor-order:' + ip, 20, 3600 * 1000)) {
      sendJson(res, 429, { error: 'Too many orders. Please try again later.' }); return;
    }
    body = body || {};
    const mode = ['full', 'bnpl', 'cart'].includes(body.mode) ? body.mode : '';
    if (!mode) throw new Error('Please choose Pay now or Buy now pay later.');
    let weeks = null;
    if (mode !== 'full') {
      weeks = Number(body.weeks);
      if (![4, 8, 12].includes(weeks)) throw new Error('Please choose pay by 4, 8 or 12 weeks.');
    }
    if (body.ageConfirmed !== true) throw new Error('Please confirm you are 18 years old or above.');
    // Payment method (2026-12-21, Jayson): customer chooses Card /
    // Cash / PayNow. Cash = driver collects cash on delivery.
    // Card/PayNow = paid on the PayLater system (enquiry only here,
    // no payment is taken by this endpoint). Anything else blocked.
    const paymentMethod = cleanText(body.paymentMethod, 20).toLowerCase();
    if (!['card', 'cash', 'paynow'].includes(paymentMethod)) {
      throw new Error('Please choose payment by Card, Cash or PayNow.');
    }
    const paymentNote = paymentMethod === 'cash'
      ? 'Cash — driver to collect cash from customer on delivery.'
      : paymentMethod === 'card'
        ? 'Card — customer pays full total now by HitPay hosted checkout; driver do not collect cash. NOT paid until HitPay confirms.'
        : 'PayNow — pay on PayLater system; driver do not collect cash. Confirm payment in system before handing over.';
    if (paymentMethod === 'card' && !hitpayKey()) {
      sendJson(res, 503, {
        error: 'Card payment is not ready yet (HitPay not connected on server). No payment taken and order not saved — please choose Cash, or try again later.',
        saved: false, cardNotReady: true, paymentStatus: 'not_ready',
      });
      return;
    }
    const customer = {
      name: cleanText(body.name, 80),
      mobile: cleanText(body.mobile, 20),
      address: cleanText(body.address, 240),
      postal: cleanText(body.postal, 6),
      unit: cleanText(body.unit, 40),
    };
    if (customer.name.length < 2) throw new Error('Your name is required.');
    if (customer.mobile.replace(/\D/g, '').length < 8) throw new Error('Valid mobile number is required.');
    if (!customer.address) throw new Error('Delivery address is required.');
    if (!/^\d{6}$/.test(customer.postal)) throw new Error('Postal code must be 6 digits.');
    const itemsIn = Array.isArray(body.items) ? body.items : [];
    if (!itemsIn.length || itemsIn.length > 50) throw new Error('No items in order.');
    // Resolve every item against the database; merge duplicates.
    const byProduct = new Map();
    for (const item of itemsIn) {
      const qty = Number(item && item.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw new Error('Quantity must be 1 to 99 per item.');
      const row = await findSupplierItem(item || {});
      if (!row) throw new Error('One product is no longer available. Please refresh and try again.');
      const ex = byProduct.get(row.id);
      if (ex) ex.qty = Math.min(99, ex.qty + qty);
      else byProduct.set(row.id, { row, qty });
    }
    // One saved order per supplier.
    const bySupplier = new Map();
    for (const { row, qty } of byProduct.values()) {
      const unitCents = Math.round(Number(row.price) * 100);
      const line = {
        productId: 'supplier-' + row.id, rawId: row.id,
        product: row.name, name: row.name, qty,
        category: row.category || '', brand: row.brand || '',
        image: productImageFor(row, row.name),
        unitPrice: unitCents / 100, lineTotal: (unitCents * qty) / 100,
      };
      const group = bySupplier.get(row.supplier_id) ||
        { supplierId: row.supplier_id, supplierName: row.supplier_name || '', items: [], totalCents: 0, bottles: 0 };
      group.items.push(line);
      group.totalCents += unitCents * qty;
      group.bottles += qty;
      bySupplier.set(row.supplier_id, group);
    }
    // Delivery fee (2026-12-24, Jayson): no minimum order.
    // Product subtotal under S$200 adds ONE S$20 customer delivery
    // fee per checkout; S$200 and above is free delivery. Server
    // checks database prices; client totals are never trusted.
    // Multi-supplier carts allocate the one fee proportionally in
    // exact cents. Commission/payout stay on product subtotal only;
    // the customer fee is not supplier sale price.
    const itemsSubtotalCents = [...bySupplier.values()].reduce((sum, g) => sum + g.totalCents, 0);
    const deliveryFeeCents = itemsSubtotalCents < 20000 ? 2000 : 0;
    const grandTotalCents = itemsSubtotalCents + deliveryFeeCents;
    const feeAllocations = [...bySupplier.values()].map((g) => {
      if (!deliveryFeeCents || !itemsSubtotalCents) return 0;
      return Math.floor(deliveryFeeCents * g.totalCents / itemsSubtotalCents);
    });
    let feeRemainder = deliveryFeeCents - feeAllocations.reduce((a, b) => a + b, 0);
    for (let i = 0; feeRemainder > 0 && feeAllocations.length; i = (i + 1) % feeAllocations.length) {
      feeAllocations[i] += 1; feeRemainder -= 1;
    }
    const now = new Date().toISOString();
    const groupList = [...bySupplier.values()];
    const groupOrderIds = groupList.map(() => liquorOrderId());
    const hitpayReference = paymentMethod === 'card' ? groupOrderIds[0] : '';
    const records = groupList.map((g, gi) => {
      const subtotal = g.totalCents / 100;
      const deliveryFee = (feeAllocations[gi] || 0) / 100;
      const totalCents = g.totalCents + (feeAllocations[gi] || 0);
      const total = totalCents / 100;
      const split = commissionSplit(subtotal);
      const first = g.items[0];
      return {
        data: {
          type: 'liquor_enquiry', source: 'liquor', status: 'new',
          orderId: groupOrderIds[gi],
          paymentStatus: paymentMethod === 'card' ? 'pending_payment'
            : paymentMethod === 'cash' ? 'cash_on_delivery' : 'not_collected',
          hitpayReference, hitpayPaymentRequestId: '', hitpayPaymentId: '',
          refundStatus: '', refundId: '', refundAmount: 0,
          supplierId: g.supplierId, supplierName: g.supplierName,
          isSupplierProduct: true, commissionVerified: true,
          product: g.items.length === 1 ? first.name : first.name + ' + ' + (g.items.length - 1) + ' more',
          items: g.items, qty: g.bottles, bottles: g.bottles,
          // price = product subtotal (commission/wallet basis);
          // total = customer payable incl. allocated delivery fee.
          price: subtotal, subtotal, itemsSubtotal: subtotal,
          deliveryFee, customerDeliveryFee: deliveryFee, total,
          mode, weeks, paymentMethod, paymentNote,
          freeDelivery: deliveryFeeCents === 0, freeDeliveryFrom: 200,
          deliveryFeeUnder200: 20,
          deliveryNote: deliveryFeeCents === 0
            ? 'Free delivery — product subtotal S$200 and above.'
            : 'Delivery fee S$20 — product subtotal under S$200.',
          weeklyAmount: weeks ? Math.round(totalCents / weeks) / 100 : null,
          commissionRate: split.commissionRate,
          commissionAmount: split.commissionAmount,
          supplierPayout: split.supplierPayout,
          supplierPayoutGross: split.supplierPayout,
          deliveryFare: 0,
          payoutStatus: 'Pending - enquiry, confirm stock and price first',
          customer,
          name: customer.name, mobile: customer.mobile,
          address: customer.address, postal: customer.postal, unit: customer.unit,
          ageConfirmed: true,
          createdAt: now,
        },
      };
    });
    let created = await sb(SUPPLIER_ORDERS, 'POST', records);
    let checkoutUrl = '';
    if (paymentMethod === 'card') {
      const base = (process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL ||
        req.headers.origin || ('https://' + (req.headers.host || 'paylater-sg.onrender.com'))).replace(/\/$/, '');
      const form = new URLSearchParams();
      form.set('amount', (grandTotalCents / 100).toFixed(2));
      form.set('currency', 'SGD');
      form.append('payment_methods[]', 'card');
      form.set('reference_number', hitpayReference);
      form.set('redirect_url', base + '/liquor.html?payment=' + encodeURIComponent(hitpayReference));
      form.set('name', customer.name);
      form.set('phone', customer.mobile);
      form.set('purpose', 'PayLater SG liquor order ' + hitpayReference);
      let hp = null;
      try { hp = await hitpayRequest('POST', '/payment-requests', { form }); } catch (e) { hp = null; }
      const hpId = hp && hp.data && hp.data.id ? String(hp.data.id) : '';
      checkoutUrl = hp && hp.data && hp.data.url ? String(hp.data.url) : '';
      if (!hp || hp.status < 200 || hp.status >= 300 || !hpId || !checkoutUrl) {
        // Checkout never started: cancel the unpaid enquiry honestly
        // instead of leaving a card order that looks payable/paid.
        for (const r of (created || [])) {
          try {
            await patchOrderData(r.id, Object.assign({}, r.data, {
              status: 'cancelled', paymentStatus: 'checkout_failed',
              paymentNote: 'Card checkout could not start on HitPay — no payment taken, order cancelled.',
            }));
          } catch (e) {}
        }
        sendJson(res, 502, {
          error: 'Card checkout could not start on HitPay. No payment taken — please try again, or choose Cash.',
          saved: true, checkoutFailed: true, paymentStatus: 'checkout_failed',
        });
        return;
      }
      const patched = [];
      for (const r of (created || [])) {
        patched.push(await patchOrderData(r.id, Object.assign({}, r.data, {
          hitpayPaymentRequestId: hpId,
        })));
      }
      created = patched;
    }
    sendJson(res, 200, {
      ok: true, saved: true, setupPending: false,
      subtotal: itemsSubtotalCents / 100,
      deliveryFee: deliveryFeeCents / 100,
      total: grandTotalCents / 100,
      freeDelivery: deliveryFeeCents === 0, freeDeliveryFrom: 200,
      checkoutUrl: checkoutUrl || undefined,
      paymentStatus: paymentMethod === 'card' ? 'pending_payment' : undefined,
      orders: (created || []).map((r) => ({
        id: r.id, orderId: r.data.orderId, supplierName: r.data.supplierName,
        subtotal: r.data.subtotal, deliveryFee: r.data.deliveryFee,
        total: r.data.total, bottles: r.data.bottles, status: r.data.status,
        mode: r.data.mode, weeks: r.data.weeks, weeklyAmount: r.data.weeklyAmount,
        paymentMethod: r.data.paymentMethod || '', paymentNote: r.data.paymentNote || '',
        paymentStatus: r.data.paymentStatus || '',
        freeDelivery: r.data.freeDelivery, freeDeliveryFrom: 200, deliveryNote: r.data.deliveryNote || '',
      })),
    });
  } catch (e) {
    if (isMissingTable(e)) {
      sendJson(res, 503, {
        error: 'Order saving setup pending. Please use the email enquiry for now.',
        setupPending: true, saved: false,
      });
      return;
    }
    sendJson(res, e.status && e.status >= 500 ? 502 : 400, { error: e.message || 'Order failed', saved: false });
  }
}
// Shape one saved order row for the supplier My orders list. Customer
// contact/address only ever goes to the owning supplier (auth checked
// by caller, query filtered by supplierId from the token).
function publicSupplierOrder(r, productRows) {
  const d = (r && r.data) || {};
  const c = d.customer || {};
  const pay = payoutBreakdown(d);
  return {
    id: r.id, orderId: d.orderId || '', type: d.type || 'checkout',
    status: d.status || 'new', created_at: r.created_at,
    product: d.product || '',
    items: enrichOrderItems(d, productRows),
    qty: Number(d.qty || d.bottles || 0), bottles: Number(d.bottles || d.qty || 0),
    price: Number(d.price || d.subtotal || d.total || 0),
    subtotal: Number(d.subtotal != null ? d.subtotal : (d.price != null ? d.price : d.total) || 0),
    deliveryFee: Number(d.deliveryFee || d.customerDeliveryFee || 0),
    customerDeliveryFee: Number(d.customerDeliveryFee || d.deliveryFee || 0),
    freeDelivery: d.freeDelivery != null ? !!d.freeDelivery : !Number(d.deliveryFee || 0),
    freeDeliveryFrom: Number(d.freeDeliveryFrom || 200),
    deliveryNote: d.deliveryNote || '',
    total: Number(d.total || d.price || 0),
    supplierName: d.supplierName || '',
    supplierAddress: d.supplierAddress || null,
    mode: d.mode || '', weeks: d.weeks || null,
    paymentMethod: d.paymentMethod || '', paymentNote: d.paymentNote || '',
    paymentStatus: d.paymentStatus || '', paidAt: d.paidAt || '',
    refundStatus: d.refundStatus || '', refundAmount: Number(d.refundAmount || 0),
    refundedAt: d.refundedAt || '', hitpayReference: d.hitpayReference || '',
    weeklyAmount: d.weeklyAmount == null ? null : Number(d.weeklyAmount),
    commissionAmount: Number(d.commissionAmount || 0),
    deliveryFare: pay.deliveryFare,
    deliveryFareSource: d.deliveryFareSource || '',
    deliveryBooking: d.deliveryBooking ? { sgOrderId: d.deliveryBooking.sgOrderId || '', sgNumber: d.deliveryBooking.sgNumber || '', fare: Number(d.deliveryBooking.fare || 0), recordedAt: d.deliveryBooking.recordedAt || '' } : null,
    supplierPayoutGross: pay.supplierPayoutGross,
    supplierPayout: pay.supplierPayout,
    payoutStatus: d.payoutStatus || '',
    customer: {
      name: c.name || d.name || '', mobile: c.mobile || d.mobile || '',
      address: c.address || d.address || '', postal: c.postal || d.postal || '',
      unit: c.unit || d.unit || '',
    },
    ageConfirmed: d.ageConfirmed === true,
  };
}


// --- Supplier wallet / history / bank cash-out (2026-12-21, Jayson) ---
// Wallet balance = confirmed payout owed (90% - delivery fare, liquor
// enquiries count only once confirmed, checkout orders as before)
// MINUS cash-out requests (pending/approved/paid reserve the money so
// it cannot be requested twice; rejected/cancelled do not deduct).
// Cash-out requests are records in paylater_supplier_orders
// (type 'supplier_cashout', status 'pending') — no new table, no auto
// transfer: company pays manually to the saved bank account, then an
// admin step (not built yet) marks it paid. History is derived from
// the same records, so it can never disagree with the balance:
//   order_payout +sale price, commission -10%, delivery_fare -fare,
//   cashout -amount. The four sum exactly to the wallet balance.
function cashoutId() {
  const d = new Date();
  const ymd = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  return 'CO-' + ymd + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}
function isCashout(d) { return d && d.type === 'supplier_cashout'; }
function cashoutDeducts(d) {
  return ['pending', 'approved', 'paid'].includes(String((d && d.status) || 'pending'));
}
function publicCashout(r) {
  const d = (r && r.data) || {};
  return {
    id: r.id, cashoutId: d.cashoutId || '', amount: Number(d.amount || 0),
    status: d.status || 'pending', created_at: r.created_at,
    bankName: d.bankName || '', bankAccountHolder: d.bankAccountHolder || '',
    bankAccountMasked: d.bankAccountMasked || '',
  };
}
function computeWallet(orows) {
  let salesCents = 0, commissionCents = 0, payoutCents = 0, payoutGrossCents = 0,
      deliveryFareCents = 0, countedOrders = 0, newOrderCount = 0,
      cashoutCents = 0, pendingCashoutCents = 0;
  const history = [], cashouts = [], orders = [];
  for (const r of (orows || [])) {
    const d = r.data || {};
    if (isCashout(d)) {
      const c = publicCashout(r);
      cashouts.push(c);
      if (cashoutDeducts(d)) {
        cashoutCents += Math.round(c.amount * 100);
        if (c.status === 'pending') pendingCashoutCents += Math.round(c.amount * 100);
        history.push({ type: 'cashout', label: 'Cash out request ' + c.cashoutId,
          detail: 'To ' + (c.bankName || 'bank') + ' ' + (c.bankAccountMasked || '') + ' · ' + c.status + ' — manual bank transfer, no auto transfer',
          amount: -c.amount, status: c.status, created_at: r.created_at });
      }
      continue;
    }
    if ((d.status || 'new') === 'new') newOrderCount += 1;
    const countsAsSale = d.type !== 'liquor_enquiry' || (d.status === 'confirmed' &&
      (d.paymentMethod !== 'card' || d.paymentStatus === 'paid'));
    const pay = payoutBreakdown(d);
    if (countsAsSale) {
      countedOrders += 1;
      const priceCents = Math.round(Number(d.price || d.total || 0) * 100);
      const commCents = Math.round(Number(d.commissionAmount || 0) * 100);
      salesCents += priceCents;
      commissionCents += commCents;
      payoutGrossCents += Math.round(pay.supplierPayoutGross * 100);
      deliveryFareCents += Math.round(pay.deliveryFare * 100);
      payoutCents += Math.round(pay.supplierPayout * 100);
      const ref = d.orderId || d.product || 'Order';
      history.push({ type: 'order_payout', label: 'Order payout ' + ref,
        detail: (d.product || '') + ' · sale ' + 'S$' + (priceCents / 100).toFixed(2) +
          ' · you receive (90%) S$' + pay.supplierPayoutGross.toFixed(2),
        amount: priceCents / 100, orderId: d.orderId || '', created_at: r.created_at });
      if (commCents) history.push({ type: 'commission', label: 'Company commission (10%) ' + ref,
        detail: 'Deducted from sale price before your 90% payout',
        amount: -commCents / 100, orderId: d.orderId || '', created_at: r.created_at });
      if (pay.deliveryFare > 0) history.push({ type: 'delivery_fare', label: 'SG Delivery fare ' + ref,
        detail: d.deliveryFareSource === 'sg-delivery-auto'
          ? 'Pay by Supplier — auto-deducted from your payout (locked)'
          : 'Deducted from your payout',
        amount: -pay.deliveryFare, orderId: d.orderId || '',
        created_at: d.deliveryFareUpdatedAt || r.created_at });
    }
    orders.push({
      orderId: d.orderId || '', product: d.product || '', price: Number(d.price || d.total || 0),
      commissionAmount: Number(d.commissionAmount || 0),
      deliveryFare: pay.deliveryFare, supplierPayoutGross: pay.supplierPayoutGross,
      supplierPayout: pay.supplierPayout,
      status: d.status || '', payoutStatus: d.payoutStatus || 'Pending manual payout',
      created_at: r.created_at,
    });
  }
  history.sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)));
  return {
    countedOrders, newOrderCount, orders, cashouts, history,
    totalSales: salesCents / 100,
    totalCommission: commissionCents / 100,
    totalPayoutGross: payoutGrossCents / 100,
    totalDeliveryFare: deliveryFareCents / 100,
    totalPayoutOwed: payoutCents / 100,
    totalCashouts: cashoutCents / 100,
    pendingCashouts: pendingCashoutCents / 100,
    walletBalance: (payoutCents - cashoutCents) / 100,
  };
}
async function supplierWalletRows(supplierId) {
  return sb(SUPPLIER_ORDERS + '?select=id,data,created_at&data->>supplierId=eq.' +
    encodeURIComponent(supplierId) + '&order=created_at.desc&limit=500', 'GET');
}
function walletPayload(w, profile, ordersAvailable) {
  return {
    ordersAvailable, setupPending: !ordersAvailable,
    walletBalance: w.walletBalance,
    totalPayoutOwed: w.totalPayoutOwed,
    totalPayoutGross: w.totalPayoutGross,
    totalCommission: w.totalCommission,
    totalDeliveryFare: w.totalDeliveryFare,
    totalCashouts: w.totalCashouts,
    pendingCashouts: w.pendingCashouts,
    bank: profile ? { bankName: profile.bankName, bankAccountHolder: profile.bankAccountHolder,
      bankAccountMasked: profile.bankAccountMasked, bankComplete: profile.bankComplete } : null,
    cashouts: w.cashouts,
    history: w.history.slice(0, 100),
    note: 'Cash out is a request only — company transfers manually to your bank account. No auto transfer.',
  };
}

// --- Pay by Supplier (2026-12-21, Jayson): supplier taps Book delivery,
// this server mints a ONE-TIME token for that confirmed order (supplier
// login required; only its SHA-256 hash is stored, 2h expiry). The token
// rides in the SG Delivery prefill link — the supplier login token never
// leaves PayLater. When the SG Delivery booking is confirmed with payment
// "Pay by Supplier", the SG Delivery SERVER reports the actual fare here;
// the fare is deducted from the supplier payout automatically
// (90% - fare). Idempotent by SG order id: a repeat report for the same
// SG booking returns ok without deducting twice; a different booking
// with the same/used token is rejected.
function deliveryTokenHash(t) {
  return crypto.createHash('sha256').update('paylater-delivery:' + String(t || '')).digest('hex');
}
async function handleDeliveryFareReport(req, res, body) {
  const ip = req.socket.remoteAddress || 'unknown';
  if (!rateLimit('delivery-fare:' + ip, 30, 3600 * 1000)) {
    sendJson(res, 429, { error: 'Too many tries. Try again later.' }); return;
  }
  try {
    const orderRef = cleanText(body && body.orderId, 80);
    const token = String((body && body.token) || '');
    const sgOrderId = cleanText(body && body.sgOrderId, 80);
    if (!orderRef || token.length < 20 || !sgOrderId) {
      sendJson(res, 400, { error: 'Order, token and SG Delivery booking id are required.' }); return;
    }
    const fare = parseDeliveryFare(body.deliveryFare);
    if (fare <= 0) { sendJson(res, 400, { error: 'Delivery fare must be more than S$0.' }); return; }
    const query = /^[0-9a-fA-F-]{36}$/.test(orderRef)
      ? SUPPLIER_ORDERS + '?select=id,data&id=eq.' + encodeURIComponent(orderRef)
      : SUPPLIER_ORDERS + '?select=id,data&data->>orderId=eq.' + encodeURIComponent(orderRef);
    const rows = await sb(query, 'GET');
    const row = rows && rows[0];
    if (!row || !row.data) { sendJson(res, 404, { error: 'Order not found.' }); return; }
    const d = row.data;
    const given = Buffer.from(deliveryTokenHash(token));
    const stored = Buffer.from(String(d.deliveryTokenHash || ''));
    if (!stored.length || given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
      sendJson(res, 403, { error: 'Delivery token is not valid for this order.' }); return;
    }
    // Idempotent replay of the same SG booking (even after expiry).
    if (d.deliveryBooking && d.deliveryBooking.sgOrderId === sgOrderId) {
      sendJson(res, 200, { ok: true, duplicate: true, orderId: d.orderId || '', deliveryFare: payoutBreakdown(d).deliveryFare, supplierPayout: payoutBreakdown(d).supplierPayout });
      return;
    }
    if (d.deliveryBooking && d.deliveryBooking.sgOrderId) {
      sendJson(res, 409, { error: 'Delivery fare already recorded for this order from another SG Delivery booking.' }); return;
    }
    if (!d.deliveryTokenExp || Date.parse(d.deliveryTokenExp) < Date.now()) {
      sendJson(res, 403, { error: 'Delivery token expired. Tap Book delivery in PayLater again.' }); return;
    }
    if (d.status !== 'confirmed') {
      sendJson(res, 409, { error: 'Order is not confirmed yet.' }); return;
    }
    const gross = payoutBreakdown(d).supplierPayoutGross;
    const data = Object.assign({}, d, {
      supplierPayoutGross: gross,
      deliveryFare: fare,
      supplierPayout: Math.round((gross - fare) * 100) / 100,
      deliveryFareSource: 'sg-delivery-auto',
      deliveryFareUpdatedAt: new Date().toISOString(),
      deliveryBooking: {
        sgOrderId, sgNumber: cleanText(body.sgNumber, 30), fare,
        recordedAt: new Date().toISOString(),
      },
    });
    const upd = await sb(SUPPLIER_ORDERS + '?id=eq.' + encodeURIComponent(row.id), 'PATCH', { data });
    if (!upd || !upd[0]) { sendJson(res, 404, { error: 'Order not found.' }); return; }
    sendJson(res, 200, { ok: true, duplicate: false, orderId: data.orderId || '', deliveryFare: fare, supplierPayout: data.supplierPayout });
  } catch (e) {
    if (isMissingTable(e)) { sendJson(res, 503, { error: 'Order saving setup pending.', setupPending: true }); return; }
    sendJson(res, 400, { error: e.message || 'Could not record delivery fare.' });
  }
}

async function handleSupplier(req, res, pathname, body) {
  const ip = req.socket.remoteAddress || 'unknown';
  try {
    if (pathname === '/api/supplier/status') {
      try {
        await sb(SUPPLIERS + '?select=id&limit=1', 'GET');
        let photoReady = false;
        try {
          const { key } = serverKey();
          const br = await fetch(SUPABASE_URL + '/storage/v1/bucket/' + PHOTO_BUCKET, { headers: { apikey: key, Authorization: 'Bearer ' + key } });
          photoReady = br.ok;
        } catch (e) { photoReady = false; }
        let multiPhotoReady = false;
        try { await sb(SUPPLIER_ITEMS + '?select=image_urls&limit=1', 'GET'); multiPhotoReady = true; }
        catch (e) { multiPhotoReady = false; }
        let ordersReady = false;
        try { await sb(SUPPLIER_ORDERS + '?select=id&limit=1', 'GET'); ordersReady = true; }
        catch (e) { ordersReady = false; }
        let profileReady = false;
        try { await sb(SUPPLIERS + '?select=office_phone,contact_person_name,contact_person_phone&limit=1', 'GET'); profileReady = true; }
        catch (e) { profileReady = false; }
        let walletReady = false;
        try { await sb(SUPPLIERS + '?select=bank_name,bank_account_holder,bank_account_number&limit=1', 'GET'); walletReady = ordersReady; }
        catch (e) { walletReady = false; }
        sendJson(res, 200, { ready: true, photoReady, multiPhotoReady, maxPhotos: 6, commissionRate: COMMISSION_RATE, bulkImport: true, bulkMax: 100, ordersReady, liquorOrders: true, liquorDeliveryFeeUnder200: 20, liquorFreeDeliveryFrom: 200, hitpayCardReady: !!hitpayKey(), hitpayAutoRefund: true, deliveryFareDeduct: true, payBySupplier: true, supplierAddress: true, deliveryFareLocked: true, supplierWallet: true, walletReady, orderItemPhotos: true, supplierProfile: true, profileReady });
      }
      catch (e) { if (isMissingTable(e)) sendJson(res, 200, { ready: false, setupPending: true }); else throw e; }
      return;
    }
    if (pathname === '/api/supplier/signup' || pathname === '/api/supplier/login') {
      if (!rateLimit('auth:' + ip, 10, 10 * 60 * 1000)) { sendJson(res, 429, { error: 'Too many tries. Wait a few minutes.' }); return; }
      const email = cleanText(body.email, 120).toLowerCase();
      const password = String(body.password || '');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Valid email is required.');
      if (password.length < 8 || password.length > 200) throw new Error('Password must be at least 8 characters.');
      if (pathname.endsWith('signup')) {
        const shopName = cleanText(body.shopName, 80);
        if (shopName.length < 2) throw new Error('Shop name is required.');
        const addr = validateSupplierAddress(body);
        const contact = validateSupplierContact(body);
        const existing = await sb(SUPPLIERS + '?select=id&email=eq.' + encodeURIComponent(email), 'GET');
        if (existing && existing[0]) { sendJson(res, 409, { error: 'Email already registered. Please log in.' }); return; }
        let created;
        try { created = await sb(SUPPLIERS, 'POST', { email, shop_name: shopName, address: addr.address, postal: addr.postal, unit: addr.unit, office_phone: contact.office_phone, contact_person_name: contact.contact_person_name, contact_person_phone: contact.contact_person_phone, password_hash: hashPassword(password) }); }
        catch (e) { if (isMissingColumn(e)) { sendJson(res,503,{error:'Supplier profile setup pending. Please try again later.',setupPending:true}); return; } throw e; }
        const sup = created[0];
        sendJson(res, 200, { token: makeToken(sup), supplier: publicSupplier(sup) });
        return;
      }
      const rows = await sb(SUPPLIERS + '?select=*&email=eq.' + encodeURIComponent(email), 'GET');
      const sup = rows && rows[0];
      if (!sup || !verifyPassword(password, sup.password_hash)) { sendJson(res, 401, { error: 'Email or password is wrong.' }); return; }
      sendJson(res, 200, { token: makeToken(sup), supplier: publicSupplier(sup) });
      return;
    }
    const auth = readToken(req);
    if (!auth) { sendJson(res, 401, { error: 'Please log in again.' }); return; }
    if (pathname === '/api/supplier/me' && req.method === 'GET') {
      let sup=null;
      try { const rows=await sb(SUPPLIERS+'?select=*&id=eq.'+encodeURIComponent(auth.sub),'GET'); sup=rows&&rows[0]; } catch(e) { if(!isMissingTable(e)) throw e; }
      sendJson(res, 200, { supplier: publicSupplier(sup||{id:auth.sub,email:auth.email,shop_name:auth.shopName,address:auth.address,postal:auth.postal,unit:auth.unit,office_phone:auth.officePhone,contact_person_name:auth.contactPersonName,contact_person_phone:auth.contactPersonPhone}) }); return;
    }
    if (pathname === '/api/supplier/me' && (req.method === 'PATCH' || req.method === 'POST')) {
      // Full profile (name/address/email/office/contact person) and/or
      // bank account, own profile only. Address-only save stays for
      // older pages. Bank fields all-or-nothing; masked response.
      const hasAddr = !!(body && (body.address != null || body.postal != null || body.unit != null));
      const hasBank = !!(body && (body.bankName != null || body.bankAccountHolder != null || body.bankAccountNumber != null));
      const hasProfile = !!(body && (body.shopName != null || body.supplierName != null || body.email != null || body.officePhone != null || body.contactPersonName != null || body.contactPersonPhone != null));
      if (!hasAddr && !hasBank && !hasProfile) throw new Error('Nothing to update.');
      const patch = {};
      if (hasProfile) {
        const shopName=cleanText(body.shopName!=null?body.shopName:body.supplierName,80);
        if(shopName.length<2) throw new Error('Supplier name is required.');
        const email=cleanText(body.email,120).toLowerCase();
        if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Valid email address is required.');
        Object.assign(patch,{shop_name:shopName,email},validateSupplierAddress(body),validateSupplierContact(body));
        const dup=await sb(SUPPLIERS+'?select=id&email=eq.'+encodeURIComponent(email),'GET');
        if(dup&&dup[0]&&dup[0].id!==auth.sub){sendJson(res,409,{error:'Email already registered by another supplier.'});return;}
      } else if (hasAddr) Object.assign(patch, validateSupplierAddress(body));
      if (hasBank) Object.assign(patch, validateSupplierBank(body));
      let upd;
      try { upd = await sb(SUPPLIERS+'?id=eq.'+encodeURIComponent(auth.sub),'PATCH',patch); }
      catch (e) {
        if ((hasBank||hasProfile) && isMissingColumn(e)) {
          sendJson(res, 503, { error: (hasProfile?'Supplier profile':'Bank account')+' setup pending. Please try again later.', setupPending: true }); return;
        }
        throw e;
      }
      if(!upd||!upd[0]){sendJson(res,404,{error:'Supplier not found.'});return;}
      sendJson(res,200,{supplier:publicSupplier(upd[0])}); return;
    }
    if (pathname === '/api/supplier/wallet' && req.method === 'GET') {
      let profile = null;
      try { const srows = await sb(SUPPLIERS+'?select=*&id=eq.'+encodeURIComponent(auth.sub),'GET');
        if (srows && srows[0]) profile = publicSupplier(srows[0]); } catch (e) {}
      let orows = [], ordersAvailable = true;
      try { orows = await supplierWalletRows(auth.sub); }
      catch (e) { if (isMissingTable(e)) { ordersAvailable = false; orows = []; } else throw e; }
      sendJson(res, 200, walletPayload(computeWallet(orows), profile, ordersAvailable));
      return;
    }
    if (pathname === '/api/supplier/cashout' && req.method === 'POST') {
      // Cash-out REQUEST only (Jayson): amount must be <= wallet
      // balance, bank account must be saved first, status pending.
      // No auto transfer — company pays manually, admin mark-paid
      // step is not built yet. Pending amount reserves the balance.
      if (!rateLimit('cashout:' + auth.sub, 10, 3600 * 1000)) {
        sendJson(res, 429, { error: 'Too many cash out requests. Try again later.' }); return;
      }
      const rawAmt = body && body.amount;
      if (typeof rawAmt === 'boolean' || rawAmt === null || rawAmt === '' || Array.isArray(rawAmt)) {
        throw new Error('Cash out amount is required.');
      }
      const amount = Math.round(Number(rawAmt) * 100) / 100;
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) {
        throw new Error('Cash out amount must be more than S$0.');
      }
      const srows = await sb(SUPPLIERS+'?select=*&id=eq.'+encodeURIComponent(auth.sub),'GET');
      const sup = srows && srows[0];
      if (!sup) { sendJson(res, 404, { error: 'Supplier not found.' }); return; }
      const profile = publicSupplier(sup);
      if (!profile.bankComplete) {
        sendJson(res, 400, { error: 'Save your bank account first, then request cash out.', bankRequired: true }); return;
      }
      let orows;
      try { orows = await supplierWalletRows(auth.sub); }
      catch (e) {
        if (isMissingTable(e)) { sendJson(res, 503, { error: 'Wallet setup pending. Please try again later.', setupPending: true }); return; }
        throw e;
      }
      const w = computeWallet(orows);
      if (Math.round(amount * 100) > Math.round(w.walletBalance * 100)) {
        sendJson(res, 400, { error: 'Amount is more than your wallet balance S$' + w.walletBalance.toFixed(2) + '.', walletBalance: w.walletBalance }); return;
      }
      const now = new Date().toISOString();
      const record = { data: {
        type: 'supplier_cashout', status: 'pending', cashoutId: cashoutId(),
        supplierId: auth.sub, supplierName: profile.shopName,
        amount, bankName: profile.bankName,
        bankAccountHolder: profile.bankAccountHolder,
        bankAccountMasked: profile.bankAccountMasked,
        createdAt: now,
      } };
      const created = await sb(SUPPLIER_ORDERS, 'POST', record);
      const all = computeWallet([created[0]].concat(orows || []));
      sendJson(res, 200, Object.assign({ ok: true, cashout: publicCashout(created[0]) },
        walletPayload(all, profile, true)));
      return;
    }
    if (pathname === '/api/supplier/summary' && req.method === 'GET') {
      // Supplier totals + wallet: products, orders, commission, payout
      // owed, cash-outs, wallet balance. Cash-out records never count
      // as orders/sales. Missing orders table degrades gracefully.
      const prows = await sb(SUPPLIER_ITEMS + '?select=id,price&supplier_id=eq.' + encodeURIComponent(auth.sub), 'GET');
      let ordersAvailable = true;
      let orows = [];
      try { orows = await supplierWalletRows(auth.sub); }
      catch (e) {
        if (isMissingTable(e)) { ordersAvailable = false; orows = []; } else throw e;
      }
      const w = computeWallet(orows);
      sendJson(res, 200, {
        commissionRate: COMMISSION_RATE,
        productCount: (prows || []).length,
        ordersAvailable,
        orderCount: w.countedOrders,
        totalOrderCount: w.orders.length,
        newOrderCount: w.newOrderCount,
        totalSales: w.totalSales,
        totalCommission: w.totalCommission,
        totalPayoutGross: w.totalPayoutGross,
        totalDeliveryFare: w.totalDeliveryFare,
        totalPayoutOwed: w.totalPayoutOwed,
        totalCashouts: w.totalCashouts,
        pendingCashouts: w.pendingCashouts,
        walletBalance: w.walletBalance,
        orders: w.orders.slice(0, 20),
      });
      return;
    }
    if (pathname === '/api/supplier/orders' && req.method === 'GET') {
      // My orders for the logged-in supplier only (token supplier id).
      // Missing orders table degrades to setup-pending, never an error
      // page, so polling in supplier.html stays quiet until SQL is run.
      try {
        const orows = await sb(SUPPLIER_ORDERS + '?select=id,data,created_at&data->>supplierId=eq.' +
          encodeURIComponent(auth.sub) + '&order=created_at.desc&limit=100', 'GET');
        let profile=null;
        try { const srows=await sb(SUPPLIERS+'?select=*&id=eq.'+encodeURIComponent(auth.sub),'GET'); if(srows&&srows[0]) profile=publicSupplier(srows[0]); } catch(e) {}
        // Product rows so old order items (saved before image/category
        // stamping) still show a photo thumbnail or category fallback.
        let productRows=[];
        try { productRows=await sb(SUPPLIER_ITEMS+'?select=id,name,brand,category,image_url,image_urls&supplier_id=eq.'+encodeURIComponent(auth.sub),'GET')||[]; }
        catch(e) { try { productRows=await sb(SUPPLIER_ITEMS+'?select=id,name,brand,category,image_url&supplier_id=eq.'+encodeURIComponent(auth.sub),'GET')||[]; } catch(e2) { productRows=[]; } }
        const orders = (orows || []).filter((r)=>!isCashout(r.data)).map((r)=>{ const o=publicSupplierOrder(r, productRows); if(profile){o.supplierAddress={address:profile.address,postal:profile.postal,unit:profile.unit};o.supplierContact={officePhone:profile.officePhone,contactPersonName:profile.contactPersonName,contactPersonPhone:profile.contactPersonPhone};o.supplierProfileComplete=profile.profileComplete;o.supplierEmail=profile.email||'';} return o; });
        sendJson(res, 200, {
          supplier: profile,
          ordersAvailable: true, setupPending: false,
          newCount: orders.filter((o) => o.status === 'new').length,
          orders,
        });
      } catch (e) {
        if (isMissingTable(e)) {
          sendJson(res, 200, { ordersAvailable: false, setupPending: true, newCount: 0, orders: [] });
        } else throw e;
      }
      return;
    }
    const tokenMatch = pathname.match(/^\/api\/supplier\/orders\/([0-9a-fA-F-]{36})\/delivery-token$/);
    if (tokenMatch && req.method === 'POST') {
      // Mint the one-time Pay-by-Supplier token for own confirmed order.
      if (!rateLimit('delivery-token:' + auth.sub, 30, 3600 * 1000)) {
        sendJson(res, 429, { error: 'Too many booking links. Try again later.' }); return;
      }
      const rows = await sb(SUPPLIER_ORDERS + '?select=id,data&id=eq.' + encodeURIComponent(tokenMatch[1]), 'GET');
      const row = rows && rows[0];
      if (!row || !row.data || row.data.supplierId !== auth.sub) {
        sendJson(res, 404, { error: 'Order not found.' }); return;
      }
      if (row.data.status !== 'confirmed') throw new Error('Confirm the order first, then book delivery.');
      if (row.data.deliveryBooking && row.data.deliveryBooking.sgOrderId) {
        sendJson(res, 409, { error: 'Delivery already booked and fare deducted for this order.' }); return;
      }
      const token = crypto.randomBytes(32).toString('base64url');
      const exp = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
      const data = Object.assign({}, row.data, {
        deliveryTokenHash: deliveryTokenHash(token), deliveryTokenExp: exp,
      });
      await sb(SUPPLIER_ORDERS + '?id=eq.' + encodeURIComponent(tokenMatch[1]), 'PATCH', { data });
      sendJson(res, 200, { token, orderId: row.data.orderId || '', expiresAt: exp });
      return;
    }
    const orderMatch = pathname.match(/^\/api\/supplier\/orders\/([0-9a-fA-F-]{36})$/);
    if (orderMatch && req.method === 'PATCH') {
      // Supplier marks own order seen / confirmed / cancelled and/or
      // records the SG Delivery fare he paid (deducted from his payout:
      // 90% - fare, commission unchanged). Ownership checked against the
      // saved supplierId; all other money/customer fields are preserved
      // from the saved record, client-sent payout/commission ignored.
      const hasStatus = !!(body && body.status != null && body.status !== '');
      const hasFare = !!(body && Object.prototype.hasOwnProperty.call(body, 'deliveryFare'));
      if (!hasStatus && !hasFare) throw new Error('Nothing to update.');
      const status = hasStatus ? cleanText(body.status, 20) : '';
      if (hasStatus && !['seen', 'confirmed', 'cancelled'].includes(status)) {
        throw new Error('Status must be seen, confirmed or cancelled.');
      }
      const deliveryFare = hasFare ? parseDeliveryFare(body.deliveryFare) : null;
      const rows = await sb(SUPPLIER_ORDERS + '?select=id,data&id=eq.' + encodeURIComponent(orderMatch[1]), 'GET');
      const row = rows && rows[0];
      if (!row || !row.data || row.data.supplierId !== auth.sub) {
        sendJson(res, 404, { error: 'Order not found.' }); return;
      }
      const finalStatus = hasStatus ? status : (row.data.status || 'new');
      if (hasFare && finalStatus === 'cancelled') {
        throw new Error('Cancelled order cannot have a delivery fare.');
      }
      if (hasStatus && status === 'confirmed' && row.data.paymentMethod === 'card'
          && row.data.paymentStatus !== 'paid') {
        sendJson(res, 409, { error: 'Card not paid yet — customer has not completed HitPay payment, so this order cannot be confirmed.' });
        return;
      }
      let refundResult = null;
      if (hasStatus && status === 'cancelled' && row.data.paymentMethod === 'card'
          && row.data.paymentStatus === 'paid' && row.data.refundStatus !== 'succeeded') {
        try {
          refundResult = await refundPaidCardOrder(row);
          row.data = refundResult.data;
        } catch (e) {
          const failed = Object.assign({}, row.data, {
            refundStatus: 'refund_failed', refundError: cleanText(e.message, 200),
          });
          let savedFailed = row;
          try { savedFailed = await patchOrderData(row.id, failed); } catch (e2) {}
          sendJson(res, 502, {
            error: 'Auto refund failed: ' + e.message + ' Order is NOT cancelled — tap Cancel again to retry the refund.',
            refundFailed: true, order: publicSupplierOrder(savedFailed),
          });
          return;
        }
      }
      // Auto fare lock (2026-12-21, Jayson): once SG Delivery reports the
      // fare (Pay by Supplier), supplier cannot edit/delete it — book how
      // much, pay how much. Manual fare stays editable until auto lands.
      if (hasFare && row.data.deliveryFareSource === 'sg-delivery-auto'
          && Math.round(deliveryFare * 100) !== Math.round(Number(row.data.deliveryFare || 0) * 100)) {
        sendJson(res, 409, { error: 'Delivery fare is locked — it was recorded automatically from your SG Delivery booking and cannot be changed.' });
        return;
      }
      const data = Object.assign({}, row.data, { status: finalStatus, statusUpdatedAt: new Date().toISOString() });
      if (hasFare) {
        const gross = payoutBreakdown(row.data).supplierPayoutGross;
        data.supplierPayoutGross = gross;
        data.deliveryFare = deliveryFare;
        data.supplierPayout = Math.round((gross - deliveryFare) * 100) / 100;
        if (row.data.deliveryFareSource !== 'sg-delivery-auto') data.deliveryFareSource = 'manual';
        data.deliveryFareUpdatedAt = new Date().toISOString();
      }
      const upd = await sb(SUPPLIER_ORDERS + '?id=eq.' + encodeURIComponent(orderMatch[1]), 'PATCH', { data });
      if (!upd || !upd[0]) { sendJson(res, 404, { error: 'Order not found.' }); return; }
      sendJson(res, 200, {
        order: publicSupplierOrder(upd[0]),
        refunded: !!(refundResult && !refundResult.duplicate),
        refundStatus: upd[0].data.refundStatus || '',
        refundAmount: Number(upd[0].data.refundAmount || 0),
      });
      return;
    }
    if (pathname === '/api/supplier/upload-photo' && req.method === 'POST') {
      await handlePhotoUpload(req, res, auth, body); return;
    }
    const itemMatch = pathname.match(/^\/api\/supplier\/products\/([0-9a-fA-F-]{36})$/);
    if (pathname === '/api/supplier/products' && req.method === 'GET') {
      const rows = await sb(SUPPLIER_ITEMS + '?select=*&supplier_id=eq.' + encodeURIComponent(auth.sub) + '&order=created_at.desc', 'GET');
      sendJson(res, 200, { products: (rows || []).map(publicItem) }); return;
    }
    if (pathname === '/api/supplier/products/bulk' && req.method === 'POST') {
      // Bulk CSV import (2026-12-21): logged-in supplier imports own
      // products only. Supplier id/shop are stamped from the token, never
      // from the file. Duplicates (same name, case-insensitive, already in
      // this supplier's list or repeated in the file) are skipped so
      // re-importing the same CSV does not create doubles.
      if (!rateLimit('bulk:' + auth.sub, 10, 3600 * 1000)) { sendJson(res, 429, { error: 'Too many bulk imports. Try again later.' }); return; }
      const rowsIn = body && body.products;
      if (!Array.isArray(rowsIn) || !rowsIn.length) throw new Error('No products in file.');
      if (rowsIn.length > 100) throw new Error('Maximum 100 products per bulk import.');
      const existing = await sb(SUPPLIER_ITEMS + '?select=name&supplier_id=eq.' + encodeURIComponent(auth.sub), 'GET');
      const seen = new Set((existing || []).map((r) => String(r.name || '').trim().toLowerCase()));
      const toCreate = []; const skipped = []; const errors = [];
      rowsIn.forEach((row, i) => {
        try {
          const data = validateProduct(row || {});
          const key = data.name.trim().toLowerCase();
          if (seen.has(key)) { skipped.push(data.name); return; }
          seen.add(key);
          toCreate.push(Object.assign({}, data, { supplier_id: auth.sub, supplier_name: auth.shopName || '' }));
        } catch (e) { errors.push('Row ' + (i + 2) + ': ' + e.message); }
      });
      let created = [];
      if (toCreate.length) {
        created = await writeItem(SUPPLIER_ITEMS, 'POST', toCreate);
        shopCache.at = 0;
      }
      sendJson(res, 200, {
        created: (created || []).length,
        skippedDuplicates: skipped.length,
        skipped,
        errors,
        live: true,
      });
      return;
    }
    if (pathname === '/api/supplier/products' && req.method === 'POST') {
      if (!rateLimit('write:' + auth.sub, 60, 3600 * 1000)) { sendJson(res, 429, { error: 'Too many product changes. Try again later.' }); return; }
      const data = validateProduct(body);
      const created = await writeItem(SUPPLIER_ITEMS, 'POST', Object.assign({}, data, { supplier_id: auth.sub, supplier_name: auth.shopName || '' }));
      shopCache.at = 0;
      sendJson(res, 200, { product: publicItem(created[0]), live: true }); return;
    }
    if (itemMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
      if (!rateLimit('write:' + auth.sub, 60, 3600 * 1000)) { sendJson(res, 429, { error: 'Too many product changes. Try again later.' }); return; }
      // Ownership enforced in the query itself: id AND supplier_id must match.
      const q = SUPPLIER_ITEMS + '?id=eq.' + encodeURIComponent(itemMatch[1]) + '&supplier_id=eq.' + encodeURIComponent(auth.sub);
      if (req.method === 'DELETE') {
        const gone = await sb(q, 'DELETE');
        if (!gone || !gone[0]) { sendJson(res, 404, { error: 'Product not found.' }); return; }
        await deleteStoredPhotos(gone[0], auth.sub);
        shopCache.at = 0; sendJson(res, 200, { deleted: true }); return;
      }
      const data = validateProduct(body);
      const beforeRows = await sb(q + '&select=*', 'GET');
      const before = beforeRows && beforeRows[0];
      if (!before) { sendJson(res, 404, { error: 'Product not found.' }); return; }
      const upd = await writeItem(q, 'PATCH', Object.assign({}, data, { updated_at: new Date().toISOString() }));
      if (!upd || !upd[0]) { sendJson(res, 404, { error: 'Product not found.' }); return; }
      // Clean up stored photos removed in this edit (best effort).
      const kept = new Set(data.image_urls || []);
      const oldUrls = new Set([...(Array.isArray(before.image_urls) ? before.image_urls : []), ...(before.image_url ? [before.image_url] : [])]);
      for (const u of oldUrls) if (!kept.has(u)) await deleteStoredPhoto(u, auth.sub);
      shopCache.at = 0; sendJson(res, 200, { product: publicItem(upd[0]), live: true }); return;
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    if (isMissingTable(e)) { setupPending(res); return; }
    sendJson(res, e.status ? (e.status < 500 ? 400 : 502) : 400, { error: e.message || 'Request failed' });
  }
}
function readJsonBody(req, res, max, cb) {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > max) req.destroy(); else chunks.push(c); });
  req.on('end', () => {
    try { cb(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
    catch (e) { sendJson(res, 400, { error: 'Bad request' }); }
  });
  req.on('error', () => { try { sendJson(res, 400, { error: 'Bad request' }); } catch (e) {} });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  let pathname = '/';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) {}

  if (pathname === '/api/health') {
    sendJson(res, 200, { ok: true, service: 'paylater-sg', keyMode: serverKey().mode });
    return;
  }
  // Kept for old cached pages: the browser no longer needs any key.
  if (pathname === '/api/getsupabasesettings') {
    sendJson(res, 200, { supabaseKey: '' });
    return;
  }
  if (pathname === '/api/records') {
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return; }
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        sendJson(res, 200, await handleRecords(payload));
      } catch (e) {
        sendJson(res, e.status && e.status < 500 ? 502 : 500, { error: e.message || 'Request failed' });
      }
    });
    req.on('error', () => { try { sendJson(res, 400, { error: 'Bad request' }); } catch (e) {} });
    return;
  }
  if (pathname === '/api/liquor-orders/delivery-fare') {
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return; }
    readJsonBody(req, res, 16 * 1024, (body) => handleDeliveryFareReport(req, res, body));
    return;
  }
  if (pathname === '/api/hitpay/webhook') {
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return; }
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 64 * 1024) req.destroy(); else chunks.push(c); });
    req.on('end', () => handleHitpayWebhook(req, res, Buffer.concat(chunks)));
    req.on('error', () => { try { sendJson(res, 400, { error: 'Bad request' }); } catch (e) {} });
    return;
  }
  if (pathname === '/api/liquor-orders/payment-status') {
    if (req.method !== 'GET') { sendJson(res, 405, { error: 'GET only' }); return; }
    const ip = req.socket.remoteAddress || 'unknown';
    if (!rateLimit('payment-status:' + ip, 60, 3600 * 1000)) {
      sendJson(res, 429, { error: 'Too many tries. Try again later.' }); return;
    }
    let ref = '';
    try { ref = new URL(req.url, 'http://localhost').searchParams.get('reference') || ''; } catch (e) {}
    confirmHitpayPayment(ref, '')
      .then((r) => sendJson(res, 200, Object.assign({ ok: true }, r)))
      .catch((e) => sendJson(res, e.status && e.status >= 400 && e.status < 600 ? e.status : 502,
        { error: e.message || 'Could not check payment.' }));
    return;
  }
  if (pathname === '/api/liquor-orders') {
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return; }
    readJsonBody(req, res, 64 * 1024, (body) => handleLiquorOrder(req, res, body));
    return;
  }
  if (pathname === '/api/supplier-products') {
    supplierShopItems().then((items) => sendJson(res, 200, { products: items }));
    return;
  }
  if (pathname.startsWith('/api/supplier/')) {
    if (req.method === 'GET') { handleSupplier(req, res, pathname, {}); return; }
    const limit = pathname === '/api/supplier/upload-photo' ? 3 * 1024 * 1024
      : pathname === '/api/supplier/products/bulk' ? 512 * 1024 : 64 * 1024;
    readJsonBody(req, res, limit, (body) => handleSupplier(req, res, pathname, body));
    return;
  }
  if (pathname.startsWith('/api/')) { sendJson(res, 404, { error: 'Not found' }); return; }
  if (pathname === '/' || pathname === '/index.html') {
    // Inject live supplier products so they merge into the shop catalogue
    // (existing checkout/plans then work for them unchanged). Empty list
    // until supplier tables exist - shop never breaks.
    supplierShopItems().then((items) => {
      const safe = JSON.stringify(items).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
      let html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
      html = html.replace('/*__SUPPLIER_PRODUCTS__*/[]', safe);
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end(html);
    }).catch(() => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      fs.createReadStream(path.join(__dirname, 'index.html')).pipe(res);
    });
    return;
  }

  const file = pathname === '/' ? 'index.html' : pathname.slice(1);
  const full = path.join(__dirname, file);
  if (!full.startsWith(__dirname) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(full);
  const type = ext === '.html' ? 'text/html' : ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.json' ? 'application/json' : 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': type });
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, () => console.log('[paylater-sg] listening on ' + PORT + ' (key mode: ' + serverKey().mode + ')'));
