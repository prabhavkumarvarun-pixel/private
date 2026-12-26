'use strict';
const tracing = require('./tracing'); // first: it hooks into http and pg as they load
const log = require('./log');
log.install(); // every console line becomes a structured, scrubbed log line
/**
 * Supply List: inventory management
 * Staff pick what their restaurant needs for next week; the owner gets one
 * shopping list per restaurant, or both combined. One dependency (the PostgreSQL driver, only used with DATABASE_URL):
 * Node's built-in http server, and a JSON file or PostgreSQL for storage.
 *
 * Settings (environment variables):
 *   PORT        port to listen on (default 3000)
 *   (No PIN any more: owners register their business and sign in with email + password.)
 *   STAFF_CODE  optional code staff must enter to submit (blank = none)
 *   DATA_DIR    where data.json is kept (default: the Railway volume if one is
 *               attached, otherwise ./data)
 *   DATABASE_URL  PostgreSQL to keep the data in instead of data.json (see store.js)
 *   PLATFORM_ADMINS  emails that may have a platform sign-in for /platform (see platform.js)
 * Okta single sign-on settings are described in auth.js.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const auth = require('./auth');
const accounts = require('./accounts');
const owners = require('./owners');
const importer = require('./importer');
const store = require('./store');
const cluster = require('./cluster');
const jobs = require('./jobs');
const backups = require('./backups');
const platform = require('./platform');
const nativePush = require('./native-push');
const receipts = require('./receipts');
const ratelimit = require('./ratelimit');
const metrics = require('./metrics');
const activityText = require('./public/activity-text.js');
const { RESTAURANTS, STARTER, EXTRA_ITEMS, SAMPLE_ITEM_NAMES } = require('./catalogs');
// The version 1.0 item list is archived (hidden, kept in data.json). KEEP_V1_ITEMS=1 keeps it
// active instead; the automated tests use that, since they are written around that list.
const V1_ARCHIVE = 'v1-uploaded-list';
const KEEP_V1_ITEMS = /^(1|on|true|yes)$/i.test(String(process.env.KEEP_V1 || process.env.KEEP_V1_ITEMS || '').trim());
// Version 1.0 had two restaurants (CB and KCE); they are archived (moved to db.archivedRestaurants,
// their boards and lists stay in the data). In version 2 every registered business is its own
// internal "restaurant" (one board, its lists and settings), so every feature works per business.
// V1_BUSINESS_ID: the business ID of the owner who may bring back the archived version 1.0 item list.
const V1_BUSINESS_ID = String(process.env.V1_BUSINESS_ID || '').trim();
// The admin/admin test account belongs to the business named here (off when not set).
const TEST_ACCOUNT_BUSINESS_ID = String(process.env.TEST_ACCOUNT_BUSINESS_ID || '').trim();

const PORT = Number(process.env.PORT) || 3000;
// Staff can change or delete a sent list only for this long after sending it (default 60 minutes).
const SENT_EDIT_MINUTES = (() => { const n = Number(process.env.SENT_EDIT_MINUTES); return Number.isFinite(n) && n > 0 ? n : 60; })();
const editUntil = (sub) => new Date(Date.parse(sub.submittedAt) + SENT_EDIT_MINUTES * 60000).toISOString();
const canStillEdit = (sub) => Date.now() < Date.parse(editUntil(sub)) && sub.week >= thisWeekStart();
const tooLateMsg = (what) => `This list was sent more than ${SENT_EDIT_MINUTES === 60 ? 'an hour' : SENT_EDIT_MINUTES + ' minutes'} ago, so it can't be ${what} any more. Ask the owner if something needs fixing.`;
// The admin console signs the owner out after this long without use (default 30 minutes).
const ADMIN_IDLE_MINUTES = (() => { const n = Number(process.env.ADMIN_IDLE_MINUTES); return Number.isFinite(n) && n > 0 ? n : 120; })();
const STAFF_CODE = String(process.env.STAFF_CODE || '');
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, 'data');
// On Railway without a volume, data.json is wiped every time the app restarts or updates.
const STORAGE_NOT_PERMANENT = !store.enabled && !!process.env.RAILWAY_ENVIRONMENT_NAME && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.DATA_DIR;
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 200 * 1024;
// Accent colours an owner can pick for their business (all dark enough for white text).
const BRAND_COLORS = [
  { hex: '#16171a', name: 'Charcoal' }, { hex: '#4f46e5', name: 'Indigo' }, { hex: '#7c3aed', name: 'Violet' }, { hex: '#1d4ed8', name: 'Blue' },
  { hex: '#0f766e', name: 'Teal' }, { hex: '#15803d', name: 'Green' }, { hex: '#c2410c', name: 'Orange' }, { hex: '#be123c', name: 'Rose' }, { hex: '#7c4a2d', name: 'Brown' },
];
const ALL = 'all'; // the owner's "both restaurants" view
// Changes whenever the app is updated; open pages reload themselves when it does.
const VERSION = crypto.createHash('sha256').update(['index.html', 'style.css'].map((f) => { try { return fs.readFileSync(path.join(__dirname, 'public', f)); } catch { return ''; } }).join('')).digest('hex').slice(0, 12);

// ---------- helpers ----------
const pad = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** The Monday that starts next week (local server time). */
function nextWeekStart(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysToMonday = ((8 - d.getDay()) % 7) || 7;
  d.setDate(d.getDate() + daysToMonday);
  return isoDate(d);
}
const isWeek = (w) => typeof w === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(w);
const MAX_WEEKS_AHEAD = 12;
/** Monday of the week that `w` (YYYY-MM-DD) is in, `add` weeks later. */
function weekStartOf(w, add = 0) {
  const [y, m, d] = w.split('-').map(Number);
  const date = new Date(y, m - 1, d + add * 7);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return isoDate(date);
}
const thisWeekStart = () => weekStartOf(isoDate(new Date()));
/** Staff may send lists for this week up to MAX_WEEKS_AHEAD weeks ahead, always starting on a Monday. */
const isOrderWeek = (w) => isWeek(w) && weekStartOf(w) === w && w >= thisWeekStart() && w <= weekStartOf(thisWeekStart(), MAX_WEEKS_AHEAD);
const cleanStr = (s, max = 100) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

// The owner's main suppliers, added once with a link to each one's website (where they sign in).
const MAIN_SUPPLIERS = [
  { name: 'Restaurant Depot', website: 'https://www.restaurantdepot.com/', match: /restaurant\s*depot/i },
  { name: 'Walmart', website: 'https://business.walmart.com/', match: /walmart/i },
  { name: 'Costco', website: 'https://www.costcobusinessdelivery.com/', match: /costco/i },
  { name: 'US Foods', website: 'https://www.usfoods.com/', match: /us\s*foods/i },
];
// Other large US foodservice suppliers the owner can add with one tap.
const SUGGESTED_SUPPLIERS = [
  { name: 'Sysco', website: 'https://shop.sysco.com/', about: 'Largest US foodservice distributor (delivery)' },
  { name: 'Gordon Food Service', website: 'https://www.gfs.com/', about: 'Foodservice distributor and GFS Stores' },
  { name: 'Performance Foodservice', website: 'https://www.performancefoodservice.com/', about: 'Broadline foodservice distributor (PFG)' },
  { name: "Sam's Club", website: 'https://www.samsclub.com/', about: 'Warehouse club with business delivery' },
  { name: 'WebstaurantStore', website: 'https://www.webstaurantstore.com/', about: 'Online restaurant supplies and equipment' },
  { name: "Chefs' Warehouse", website: 'https://www.chefswarehouse.com/', about: 'Specialty and premium ingredients' },
];
/** A web address the owner typed: "costco.com" becomes https://costco.com. Only http(s). */
function cleanUrl(v) {
  let t = String(v ?? '').trim().slice(0, 300);
  if (!t) return '';
  if (!/^https?:\/\//i.test(t)) t = 'https://' + t;
  try { const u = new URL(t); return /^https?:$/.test(u.protocol) && u.hostname.includes('.') ? u.href : null; } catch { return null; }
}
/** Who a list belongs to: the Okta email when signed in, otherwise the typed name. */
const ownerKey = (s) => s.employeeKey || s.employee.toLowerCase();
function newId() { return crypto.randomBytes(6).toString('hex'); }
/** Built-in items get an id from their name, so it stays the same if the data file is ever started again. */
const seedId = (name) => crypto.createHash('sha1').update('item:' + name.toLowerCase()).digest('hex').slice(0, 12);
/** Changes whenever the item list changes, so open pages know to load it again. */
function catalogVersion() {
  const h = crypto.createHash('sha1');
  for (const i of db.items) if (i.active) h.update(`${i.id}|${i.name}|${i.unit}|${i.category}|${i.restaurants.join(',')}\n`);
  return h.digest('hex').slice(0, 12);
}
const OLD_ABOUT_APP = 'Supply List replaces the kitchen whiteboard. Everyone adds what is running low to one shared board from their phone, and on order day the list goes to the owner automatically, sorted and ready for shopping. No more photos of the whiteboard, lost messages or forgotten items.';
const DEFAULT_ABOUT = {
  app: 'Supply List is inventory management for your business. Your team records what is running low from any phone on one live stock list, and on order day the order goes to the owner automatically, sorted by category and supplier. Deliveries, spend and every change are tracked, so nothing is forgotten or ordered twice.',
  contact: '',
};

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------- storage ----------
let db;
function load() {
  try {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    db = {};
  }
  if (migrate()) { try { save(); } catch {} }
}
/** True when the data file can be written (checked at start and on the owner page). */
function storageWritable() {
  if (store.enabled) return store.status().ok;
  try { save(); return true; } catch { return false; }
}
function save() {
  // With a database, the change is written to it a moment later (store.js).
  if (store.enabled) return store.queue();
  const text = JSON.stringify(db, null, 2);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, text);
    // Atomic replace, so a crash never leaves half a file. Some disks refuse renames: then write directly.
    try { fs.renameSync(tmp, DATA_FILE); } catch { fs.writeFileSync(DATA_FILE, text); fs.rmSync(tmp, { force: true }); }
  } catch (e) {
    console.error(`Could not save ${DATA_FILE}:`, e.message);
    const err = new Error('The server could not save. Ask the owner to check the storage (volume) on Railway.');
    err.status = 500;
    throw err;
  }
}

/**
 * Bring saved data up to date. Returns true when something changed.
 * Data from before there were two restaurants belongs to CB, the first one.
 */
function migrate() {
  let changed = false;
  db.items ||= []; db.submissions ||= []; db.purchased ||= {};
  db.boards ||= {}; db.orderDays ||= {}; db.autoSent ||= {}; db.whatsapp ||= {}; db.deleted ||= []; db.prices ||= {}; db.spend ||= {}; db.suppliers ||= []; db.deliveries ||= {}; db.activity ||= []; db.reminders ||= {}; db.reminded ||= {}; db.pushSubs ||= []; db.receipts ||= []; db.about ||= { ...DEFAULT_ABOUT };
  for (const a of db.activity) a.id ||= newId(); // entries from before each had its own id
  // The founder section was removed from the app: drop its stored details too.
  for (const k of ['founder', 'founderTitle', 'founderIcon', 'founderBio', 'founderTags']) if (k in db.about) { delete db.about[k]; changed = true; }
  // The old default About text (the kitchen whiteboard) becomes the inventory one, unless it was edited.
  for (const a of [db.about, ...Object.values(db.aboutBy || {})]) if (a && a.app === OLD_ABOUT_APP) { a.app = DEFAULT_ABOUT.app; changed = true; }
  if (!Array.isArray(db.restaurants)) {
    const first = RESTAURANTS[0].id;
    const used = new Set(db.submissions.flatMap((s) => s.items.map((l) => l.itemId)));
    for (const i of db.items) {
      i.restaurants ||= [first];
      // The first version came with a sample list; hide sample items nobody used,
      // now that there is a real list. Hidden items can be brought back.
      if (!used.has(i.id) && SAMPLE_ITEM_NAMES.includes(i.name)) i.active = false;
    }
    for (const s of db.submissions) s.restaurantId ||= first;
    for (const k of Object.keys(db.purchased)) {
      if (isWeek(k)) { db.purchased[`${first}:${k}`] = db.purchased[k]; delete db.purchased[k]; }
    }
    db.restaurants = [];
    changed = true;
  }
  db.archivedRestaurants ||= []; db.businesses ||= []; db.owners ||= []; db.aboutBy ||= {}; db.brandBy ||= {};
  // Version 2: staff join a business with its ID; the admin/admin test account is turned on per business (syncTestAccount).
  if (!KEEP_V1_ITEMS && !db.testAccountRetired) {
    for (const u of db.users || []) if (u.test) { u.disabled = true; u.tokenVersion = (u.tokenVersion || 0) + 1; }
    db.testAccountAdded = true; db.testAccountRetired = true; changed = true;
  }
  if (KEEP_V1_ITEMS) {
    for (const r of RESTAURANTS) {
      if (!db.restaurants.some((x) => x.id === r.id)) { db.restaurants.push({ id: r.id, name: r.name }); changed = true; }
    }
  } else {
    if (!db.v1RestaurantsArchived) {
      const v1 = new Set(RESTAURANTS.map((r) => r.id));
      for (const r of db.restaurants.filter((x) => v1.has(x.id))) db.archivedRestaurants.push({ ...r, archived: V1_ARCHIVE, archivedAt: new Date().toISOString() });
      db.restaurants = db.restaurants.filter((x) => !v1.has(x.id));
      db.v1RestaurantsArchived = true;
      changed = true;
    }
  }
  // The first board version wrote "added by X" into each item's note and named the list
  // "Board (sent by X)". Keep who added it separately and show the sender's name.
  for (const sub of db.submissions) {
    if (sub.employeeKey !== 'board') continue;
    const m = /^Board \(sent by (.+)\)$/.exec(sub.employee || '');
    if (m) { sub.employee = m[1]; changed = true; }
    for (const l of sub.items) {
      const n = /^(.*?)(?:\s*·\s*)?added by (.+)$/.exec(l.note || '');
      if (n) { l.note = n[1].trim(); l.by ||= n[2].trim(); changed = true; }
    }
  }
  if (!db.starterAdded) {
    const ids = RESTAURANTS.map((r) => r.id);
    for (const [category, ...list] of STARTER) {
      for (const [name, unit] of list) {
        const same = db.items.find((i) => i.active && sameName(i.name, name));
        if (same) same.restaurants = [...new Set([...same.restaurants, ...ids])];
        else db.items.push({ id: db.items.some((i) => i.id === seedId(name)) ? newId() : seedId(name), name, category, unit, restaurants: ids, active: true });
      }
    }
    db.starterAdded = true;
    changed = true;
  }
  // More items for both restaurants, added once (the owner can change them afterwards).
  if (!db.extraItemsAdded) {
    const ids = RESTAURANTS.map((r) => r.id);
    for (const [category, ...list] of EXTRA_ITEMS) {
      for (const [name, unit] of list) {
        const same = db.items.find((i) => i.active && sameName(i.name, name));
        if (same) same.restaurants = [...new Set([...same.restaurants, ...ids])];
        else db.items.push({ id: db.items.some((i) => i.id === seedId(name)) ? newId() : seedId(name), name, category, unit, restaurants: ids, active: true });
      }
    }
    db.extraItemsAdded = true;
    changed = true;
  }
  if (!db.mainSuppliersAdded) {
    for (const ms of MAIN_SUPPLIERS) {
      const have = db.suppliers.find((x) => ms.match.test(x.name));
      if (have) { if (!have.website) have.website = ms.website; }
      else db.suppliers.push({ id: newId(), name: ms.name, whatsapp: '', note: '', website: ms.website });
    }
    db.mainSuppliersAdded = true;
    changed = true;
  }
  // Version 1.0 used the item list the owner uploaded (STARTER + EXTRA_ITEMS). For version 2 the
  // owner scrapped it: those items are hidden and tagged, never erased, so they can be brought back.
  if (!db.v1ListArchived && !KEEP_V1_ITEMS) {
    const names = [...STARTER, ...EXTRA_ITEMS].flatMap(([, ...list]) => list.map(([name]) => name));
    for (const i of db.items) {
      if (i.active && names.some((n) => sameName(n, i.name))) { i.active = false; i.archived = V1_ARCHIVE; }
    }
    db.v1ListArchived = true;
    changed = true;
  }
  // Everything is ordered by the box or bag, so items have no units (kg, litres…): just a number.
  if (!db.unitsRemoved) {
    for (const i of db.items) i.unit = '';
    for (const b of Object.values(db.boards)) for (const l of Object.values(b.lines || {})) l.unit = '';
    db.unitsRemoved = true;
    changed = true;
  }
  return changed;
}
/** A new business gets its own internal board: an id from its name, e.g. "spice-garden-3f9a". */
function createPlace(business) {
  const base = business.name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'business';
  let id;
  do id = `${base}-${crypto.randomBytes(2).toString('hex')}`;
  while (db.restaurants.some((r) => r.id === id) || db.archivedRestaurants.some((r) => r.id === id));
  db.restaurants.push({ id, name: business.name });
  // The usual suppliers, with their websites, to start from (the owner can change them).
  for (const ms of MAIN_SUPPLIERS) db.suppliers.push({ id: newId(), name: ms.name, whatsapp: '', note: '', website: ms.website, businessIds: [id] });
  return id;
}
/** Suppliers of version 1.0 have no businessIds: they belong to the version 1.0 setup only. */
const supplierIn = (x, rids) => (x.businessIds ? x.businessIds.some((r) => rids.includes(r)) : rids.some((r) => RESTAURANTS.some((v) => v.id === r) || r === 'board'));
const findRestaurant = (id) => db.restaurants.find((r) => r.id === String(id || '').toLowerCase()) || null;
const restaurantName = (id) => findRestaurant(id)?.name || id;

// ---------- http helpers ----------
/** Which compression the phone or browser accepts: 'br' (smallest), 'gzip', or none. */
function encodingFor(req) {
  const a = String(req?.headers?.['accept-encoding'] || '');
  return /\bbr\b/.test(a) ? 'br' : /\bgzip\b/.test(a) ? 'gzip' : '';
}
/** Answers bigger than this are compressed (smaller ones gain nothing). */
const COMPRESS_MIN = 1024;
function send(res, status, body, headers = {}) {
  if (res.headersSent || res.writableEnded) return; // already answered (e.g. the time limit ran out first)
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  let out = isJson ? JSON.stringify(body) : body;
  const h = {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  };
  // Compress the data (board, items, lists): about 4-8 times less to download on a phone.
  // Fast settings, so it costs well under a millisecond for a typical answer.
  const enc = encodingFor(res.req);
  if (enc && Buffer.byteLength(out) >= COMPRESS_MIN && !h['Content-Encoding']) {
    out = enc === 'br'
      ? zlib.brotliCompressSync(out, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
      : zlib.gzipSync(out, { level: 5 });
    h['Content-Encoding'] = enc; h['Vary'] = 'Accept-Encoding';
  }
  res.writeHead(status, h);
  res.end(out);
}
const fail = (res, status, error) => send(res, status, { error });

/** The visitor's address. Behind Railway's proxy it is the last one the proxy added. */
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : req.socket.remoteAddress || '';
}
function readBody(req, max = MAX_BODY) {
  if (req.rawBody) { // read already, before taking the write lock (see readAhead)
    const b = req.rawBody;
    if (b.length > max) return Promise.reject(Object.assign(new Error(max > MAX_BODY ? 'That file is too large (up to 5 MB)' : 'Request too large'), { status: 413 }));
    if (!b.length) return Promise.resolve({});
    try { return Promise.resolve(JSON.parse(b.toString('utf8'))); } catch { return Promise.reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
  }
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        // Answer "too large" first, then stop reading (cut off if it keeps coming).
        if (!chunks.tooBig) { chunks.tooBig = true; chunks.length = 0; reject(Object.assign(new Error(max > MAX_BODY ? 'That file is too large (up to 5 MB)' : 'Request too large'), { status: 413 })); }
        if (size > max + 20 * 1024 * 1024) req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.tooBig) return;
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// ---------- lists ----------
/** Turn what a staff member sent into clean lines, trusting the item list for names and units. */
/** The item a line is for. An old page may still use an earlier id: then find it by its name. */
function findItem(raw, rid, activeOnly = true) {
  const ok = (i) => i.restaurants.includes(rid) && (!activeOnly || i.active);
  const name = cleanStr(raw?.name, 80);
  return db.items.find((i) => i.id === raw.itemId && ok(i)) || (name && db.items.find((i) => i.active && ok(i) && sameName(i.name, name))) || null;
}
function normaliseLines(lines, restaurantId, defaultBy = '') {
  if (!Array.isArray(lines)) return [];
  const out = new Map();
  for (const raw of lines.slice(0, 300)) {
    const qty = Math.round(Number(raw?.qty) * 100) / 100;
    if (!(qty > 0) || qty > 100000) continue;
    const note = cleanStr(raw?.note, 200);
    const by = cleanStr(raw?.by, 60) || defaultBy;
    if (raw?.itemId) {
      const item = findItem(raw, restaurantId, false);
      if (!item) continue;
      out.set(item.id, { itemId: item.id, name: item.name, category: item.category, unit: item.unit, qty, note, ...(by && { by }) });
    } else {
      const name = cleanStr(raw?.name, 80);
      if (!name) continue;
      out.set('custom:' + name.toLowerCase(), { itemId: null, name, category: 'Other (added by staff)', unit: '', qty, note, ...(by && { by }) });
    }
  }
  return [...out.values()];
}

const lineKey = (l) => l.itemId || 'custom:' + l.name.toLowerCase() + '|' + String(l.unit || '').toLowerCase();
const restaurantsIn = (rid) => (rid === ALL ? db.restaurants.map((r) => r.id) : [rid]);

/**
 * What happened to each item of a sent list, so staff see their request was acted on:
 * bought (the owner ticked it), then arrived / short / missing (the delivery check).
 */
function listProgress(rid, sub) {
  const bought = db.purchased[`${rid}:${sub.week}`] || {};
  const del = db.deliveries[`${rid}:${sub.week}`] || {};
  const status = {};
  const progress = { total: sub.items.length, bought: 0, arrived: 0, short: 0, missing: 0 };
  for (const l of sub.items) {
    const key = lineKey(l), d = del[key];
    let st = null;
    if (d?.status === 'ok') st = { s: 'arrived' };
    else if (d?.status === 'short') st = { s: 'short', got: d.got, ordered: d.ordered };
    else if (d?.status === 'missing') st = { s: 'missing' };
    else if (bought[key]) st = { s: 'bought' };
    if (!st) continue;
    status[key] = st;
    if (st.s !== 'missing') progress.bought++;
    if (st.s === 'arrived') progress.arrived++; else if (st.s === 'short') progress.short++; else if (st.s === 'missing') progress.missing++;
  }
  return { status, progress };
}

/** The shopping list for one restaurant, or for all of them (rid = "all"). */
// The name of one line of a week's list, for the activity log.
function lineName(rids, week, key) {
  for (const sub of db.submissions) if (rids.includes(sub.restaurantId) && sub.week === week) for (const l of sub.items) if (lineKey(l) === key) return db.items.find((i) => i.id === l.itemId)?.name || l.name;
  return null;
}

function weekSummary(rid, week, { lite = false } = {}) {
  const rids = restaurantsIn(rid);
  const subs = db.submissions.filter((s) => rids.includes(s.restaurantId) && s.week === week);
  const order = new Map(db.items.map((i, idx) => [i.id, idx]));
  const agg = new Map();
  for (const s of subs) {
    for (const l of s.items) {
      const key = lineKey(l);
      let row = agg.get(key);
      if (!row) {
        const cat = l.itemId ? db.items.find((i) => i.id === l.itemId) : null;
        row = { key, itemId: l.itemId || null, supplierId: cat?.supplierId || null, name: cat?.name || l.name, category: cat?.category || l.category, unit: cat?.unit || l.unit, total: 0, byRestaurant: {}, requests: [] };
        agg.set(key, row);
      }
      row.total = Math.round((row.total + l.qty) * 100) / 100;
      row.byRestaurant[s.restaurantId] = Math.round(((row.byRestaurant[s.restaurantId] || 0) + l.qty) * 100) / 100;
      row.requests.push({ employee: l.by || s.employee, restaurant: s.restaurantId, qty: l.qty, note: l.note });
    }
  }
  // Much more than usual? (Left out for the spend report, which only needs totals.)
  const usual = lite ? {} : Object.fromEntries(rids.map((r) => [r, usualAmounts(r, week)]));
  // A row counts as bought when every restaurant that asked for it has it ticked.
  for (const row of agg.values()) {
    if (!lite) row.unusual = rids.filter((r) => isUnusual(row.byRestaurant[r] || 0, usual[r][row.key])).map((r) => ({ restaurant: r, qty: row.byRestaurant[r], usual: usual[r][row.key] }));
    row.purchased = Object.keys(row.byRestaurant).every((r) => db.purchased[`${r}:${week}`]?.[row.key]);
    // Cost: quantity × price per unit (the price set for that week, else the item's price).
    const prices = Object.keys(row.byRestaurant).map((r) => priceFor(r, week, row.key));
    row.price = prices.every((x) => x === prices[0]) ? prices[0] : null;
    row.cost = prices.every((x) => x != null) ? money(Object.keys(row.byRestaurant).reduce((t, r, i) => t + row.byRestaurant[r] * prices[i], 0)) : null;
  }
  // Grouped by category (in the order categories first appear in the inventory), then in inventory order.
  const catRank = new Map();
  for (const i of db.items) if (i.restaurants?.some((r) => rids.includes(r)) && !catRank.has(i.category)) catRank.set(i.category, catRank.size);
  const rank = (c) => (catRank.has(c) ? catRank.get(c) : 1e9);
  const rows = [...agg.values()].sort((a, b) => {
    const ia = order.has(a.key) ? order.get(a.key) : 1e9;
    const ib = order.has(b.key) ? order.get(b.key) : 1e9;
    return rank(a.category) - rank(b.category) || String(a.category).localeCompare(String(b.category)) || ia - ib || a.name.localeCompare(b.name);
  });
  return {
    restaurant: rid === ALL ? { id: ALL, name: 'Both restaurants' } : findRestaurant(rid),
    restaurants: rids.map((r) => ({ id: r, name: restaurantName(r) })),
    week,
    rows,
    estimated: money(rows.reduce((t, r) => t + (r.cost || 0), 0)),
    unpriced: rows.filter((r) => r.cost == null).length,
    actual: Object.fromEntries(rids.map((r) => [r, db.spend[`${r}:${week}`]?.amount ?? null])),
    delivery: Object.fromEntries(rids.map((r) => [r, db.deliveries[`${r}:${week}`] || {}])),
    submissions: subs
      .map((s) => ({ id: s.id, restaurant: s.restaurantId, employee: s.employee, note: s.note, submittedAt: s.submittedAt, updatedAt: s.updatedAt, items: s.items }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  };
}

// ---------- unusual amounts ----------
/**
 * The usual weekly amount of each item for one restaurant: the middle value (median)
 * of its weekly totals over the last 12 weeks it was ordered, leaving out `skipWeek`.
 * Needs at least 2 weeks of history.
 */
function usualAmounts(rid, skipWeek) {
  const perWeek = new Map(); // line key -> Map(week -> total)
  for (const s of db.submissions) {
    if (s.restaurantId !== rid || s.week === skipWeek) continue;
    for (const l of s.items) {
      const k = lineKey(l);
      const m = perWeek.get(k) || perWeek.set(k, new Map()).get(k);
      m.set(s.week, (m.get(s.week) || 0) + l.qty);
    }
  }
  const out = {};
  for (const [k, m] of perWeek) {
    const vals = [...m.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 12).map((e) => e[1]).sort((a, b) => a - b);
    if (vals.length < 2) continue;
    const mid = vals.length >> 1;
    out[k] = vals.length % 2 ? vals[mid] : money((vals[mid - 1] + vals[mid]) / 2);
  }
  return out;
}
/** At least 3 times the usual amount, and at least 3 more. */
const isUnusual = (qty, usual) => usual > 0 && qty >= usual * 3 && qty - usual >= 3;

// ---------- delivery check ----------
/**
 * Add (or take back) an amount of one item on a restaurant's board, for items that
 * were missing or short in a delivery.
 */
function adjustBoard(rid, wk, row, delta, why) {
  const id = boardId(rid, wk);
  const key = row.itemId || 'custom:' + row.name.toLowerCase();
  const b = (db.boards[id] ||= { lines: {}, note: '', updatedAt: null });
  const old = b.lines[key];
  const qty = money((old?.qty || 0) + delta);
  const now = new Date().toISOString();
  if (qty <= 0) delete b.lines[key];
  else b.lines[key] = { ...(old || { itemId: row.itemId, name: row.name, category: row.itemId ? row.category : 'Other (added by staff)', unit: '' }), qty, note: old?.note || why, by: old?.by || 'Delivery check', at: now };
  b.updatedAt = now;
  if (!Object.keys(b.lines).length && !b.note && !b.sentAt) delete db.boards[id];
}
const cleanPhone = (v) => String(v || '').replace(/\D/g, '').slice(0, 15);

// ---------- spend ----------
const money = (n) => Math.round(n * 100) / 100;
/** Price per unit of an item (or a staff-added line) for one restaurant and week. */
function priceFor(rid, week, key) {
  const p = db.prices[`${rid}:${week}`]?.[key];
  if (p != null) return p;
  return db.items.find((i) => i.id === key)?.price ?? null;
}
const cleanMoney = (v) => {
  if (v === null || v === '' || v === undefined) return null;
  const n = Math.round(Number(String(v).replace(/[$,\s]/g, '')) * 100) / 100;
  return Number.isFinite(n) && n >= 0 && n <= 1e7 ? n : undefined;
};
/** Estimated and actual spend per week, newest first. */
function weeklySpend(rids) {
  const weeks = new Set();
  for (const s of db.submissions) if (rids.includes(s.restaurantId)) weeks.add(s.week);
  for (const k of Object.keys(db.spend)) { const [r, w] = k.split(':'); if (rids.includes(r)) weeks.add(w); }
  return [...weeks].sort().reverse().slice(0, 104).map((week) => {
    const row = { week, estimated: {}, actual: {}, unpriced: 0 };
    for (const r of rids) {
      const sum = weekSummary(r, week, { lite: true });
      row.estimated[r] = sum.rows.length ? sum.estimated : null;
      row.unpriced += sum.unpriced;
      row.actual[r] = db.spend[`${r}:${week}`]?.amount ?? null;
    }
    return row;
  });
}

/** Restaurants this person may send lists for. null = any (no Okta groups to go by). */
function allowedRestaurants(user) {
  if (!user || !Array.isArray(user.restaurants)) return null;
  return user.restaurants.filter((id) => findRestaurant(id));
}

// ---------- the board: one shared list per restaurant and week ----------
// Staff add things during the week as stock runs low. On order day the board is sent to the owner, by a person or automatically.
const BOARD_KEY = 'board'; // employeeKey of a list that came from the board
const boardId = (rid, week) => `${rid}:${week}`;
const getBoard = (rid, week) => db.boards[boardId(rid, week)] || null;
function boardOut(rid, week) {
  const b = getBoard(rid, week);
  return {
    week,
    lines: b ? Object.entries(b.lines).map(([key, l]) => ({ key, ...l })) : [],
    note: b?.note || '', noteBy: b?.noteBy || '', updatedAt: b?.updatedAt || null,
    sentAt: b?.sentAt || null, sentBy: b?.sentBy || null, sentId: b?.sentId || null,
    orderDay: db.orderDays[rid] || null,
    catalogVersion: catalogVersion(),
    whatsapp: db.whatsapp[rid] || null, // the owner's WhatsApp number for this restaurant's lists
    reminderHours: db.reminders[rid] || null,
  };
}
// ---------- activity log ----------
const ACTIVITY_MAX = 10000;
/**
 * One page of a newest-first list: entries older than `before` (an ISO time), `limit` of them.
 * Returns { page, more }. Lists are paged so a phone gets a screenful, not the whole history.
 */
function pageOf(list, url, { def = 50, max = 500, at = (e) => e.at } = {}) {
  const before = url.searchParams.get('before') || '';
  const limit = Math.min(max, Math.max(1, Number(url.searchParams.get('limit')) || def));
  const rest = before ? list.filter((e) => at(e) < before) : list;
  return { page: rest.slice(0, limit), more: rest.length > limit };
}
/** Does an activity entry match a search (who, item, note, staff, and what it says)? */
function activityMatches(e, q, extra = []) {
  if (!q) return true;
  let said = ''; try { said = activityText(e)[1]; } catch {}
  return [e.who, e.item, e.staff, e.note, said, ...extra].some((x) => String(x || '').toLowerCase().includes(q));
}
/**
 * Note who did what. Quick taps on the same item by the same person within a few
 * minutes are kept as one entry ("Milk 1 → 4", not four entries).
 */
function logActivity(rid, who, type, fields = {}) {
  const now = new Date();
  const last = db.activity[0];
  const qtyTypes = ['add', 'change', 'remove'];
  if (last && qtyTypes.includes(type) && (last.type === 'add' || last.type === 'change') && last.rid === rid && last.who === who && last.item === fields.item && now - Date.parse(last.at) < 3 * 60000) {
    const to = type === 'remove' ? 0 : fields.to;
    if (last.type === 'add') { if (!to) { db.activity.shift(); return; } last.to = to; }
    else if (to === last.from) { db.activity.shift(); return; }
    else if (!to) { last.type = 'remove'; delete last.to; }
    else last.to = to;
    last.at = now.toISOString();
    return;
  }
  // A price or spend typed again soon after just updates the last entry.
  if (last && (type === 'price' || type === 'spend') && last.type === type && last.rid === rid && last.who === who && last.item === fields.item && last.week === fields.week && now - Date.parse(last.at) < 3 * 60000) {
    Object.assign(last, fields, { at: now.toISOString() });
    return;
  }
  db.activity.unshift({ id: newId(), at: now.toISOString(), rid, who: who || 'Someone', type, ...fields });
  if (db.activity.length > ACTIVITY_MAX) db.activity.length = ACTIVITY_MAX;
}

/** Change lines on the board. Each line is set on its own, so two people adding at once don't undo each other. */
function changeBoard(rid, week, by, { lines, note, clear }) {
  const id = boardId(rid, week);
  const b = (db.boards[id] ||= { lines: {}, note: '', updatedAt: null });
  const now = new Date().toISOString();
  let changed = false;
  if (clear) { const n = Object.keys(b.lines).length; if (n || b.note) logActivity(rid, by, 'clear', { n }); b.lines = {}; b.note = ''; changed = true; }
  for (const raw of Array.isArray(lines) ? lines.slice(0, 300) : []) {
    const qty = Math.round(Number(raw?.qty) * 100) / 100;
    if (!(qty >= 0) || qty > 100000) continue;
    let key, line;
    if (raw?.itemId) {
      const item = findItem(raw, rid);
      if (!item) continue;
      key = item.id; line = { itemId: item.id, name: item.name, category: item.category, unit: item.unit };
    } else {
      const name = cleanStr(raw?.name, 80);
      if (!name) continue;
      key = 'custom:' + name.toLowerCase();
      line = { itemId: null, name, category: 'Other (added by staff)', unit: '' };
    }
    if (!qty) { if (b.lines[key]) { logActivity(rid, by, 'remove', { item: b.lines[key].name, from: b.lines[key].qty }); delete b.lines[key]; changed = true; } continue; }
    const old = b.lines[key];
    const lineNote = raw.note === undefined ? old?.note || '' : cleanStr(raw.note, 200);
    if (old && old.qty === qty && old.note === lineNote) continue;
    if (!old) logActivity(rid, by, 'add', { item: line.name, to: qty });
    else if (old.qty !== qty) logActivity(rid, by, 'change', { item: line.name, from: old.qty, to: qty });
    else logActivity(rid, by, 'line-note', { item: line.name, note: lineNote });
    b.lines[key] = { ...line, qty, note: lineNote, by: old && old.qty === qty ? old.by : by, at: now };
    changed = true;
  }
  if (note !== undefined && cleanStr(note, 500) !== b.note) { b.note = cleanStr(note, 500); b.noteBy = by; changed = true; logActivity(rid, by, 'note', { note: b.note }); }
  if (changed) b.updatedAt = now;
  if (!Object.keys(b.lines).length && !b.note && !b.sentAt) delete db.boards[id];
  return changed;
}
/**
 * Send the board to the owner: it becomes a list on the owner page and the board is
 * cleared for what comes next. Each send is its own list; staff can edit a sent list.
 */
function sendBoard(rid, week, sentBy) {
  const b = getBoard(rid, week);
  if (!b || (!Object.keys(b.lines).length && !b.note)) return null;
  const now = new Date().toISOString();
  const items = Object.values(b.lines).map(({ itemId, name, category, unit, qty, note, by }) => ({ itemId, name, category, unit, qty, note, by }));
  const sub = { id: newId(), restaurantId: rid, week, employee: sentBy, employeeKey: BOARD_KEY, items, note: b.note, submittedAt: now, updatedAt: now };
  db.submissions.push(sub);
  logActivity(rid, sentBy, 'send', { n: items.length, week });
  Object.assign(b, { lines: {}, note: '', noteBy: '', updatedAt: now, sentAt: now, sentBy, sentId: sub.id });
  return sub;
}
const hasUnsent = (b) => !!b && (Object.keys(b.lines).length > 0 || !!b.note) && (!b.sentAt || b.updatedAt > b.sentAt);

/** Date, weekday and time now in the owner's time zone. */
function localNow(tz, now = new Date()) {
  let parts;
  try { parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(now).map((p) => [p.type, p.value])); }
  catch { return localNow('UTC', now); }
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday), time: `${parts.hour}:${parts.minute}` };
}
/** On order day, at the set time, send each board that has something not sent yet. */
function autoSendBoards(now = new Date()) {
  let changed = false;
  for (const r of db.restaurants) {
    const od = db.orderDays[r.id];
    if (!od) continue;
    const t = localNow(od.tz, now);
    if (t.day !== od.day || t.time < od.time || db.autoSent[r.id] === t.date) continue;
    const week = weekStartOf(t.date, 1); // the order is for the week after order day
    if (hasUnsent(getBoard(r.id, week))) sendBoard(r.id, week, 'automatic, order day');
    db.autoSent[r.id] = t.date;
    changed = true;
  }
  if (changed) save();
}
/** The week the next order is for: order day is today (not sent yet) or the next one coming up. */
function orderWeekFor(rid, now = new Date()) {
  const od = db.orderDays[rid];
  if (!od) return null;
  const t = localNow(od.tz, now);
  const doneToday = t.time >= od.time && db.autoSent[rid] === t.date;
  let days = (od.day - t.day + 7) % 7;
  if (days === 0 && doneToday) days = 7;
  const [y, m, d] = t.date.split('-').map(Number);
  return weekStartOf(isoDate(new Date(y, m - 1, d + days)), 1);
}
const isTime = (t) => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);

// ---------- monthly report ----------
const prevMonth = (m) => { const [y, mo] = m.split('-').map(Number); return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`; };
/** Spend and what was ordered in one month (weeks that start in it), per restaurant. */
function monthReport(month, withPrev = true, rids = db.restaurants.map((r) => r.id)) {
  const weeks = new Set();
  for (const x of db.submissions) if (rids.includes(x.restaurantId) && x.week.startsWith(month)) weeks.add(x.week);
  for (const k of Object.keys(db.spend)) { const [r, w] = k.split(':'); if (rids.includes(r) && w?.startsWith(month)) weeks.add(w); }
  const restaurants = db.restaurants.filter((r) => rids.includes(r.id)).map((r) => {
    const cats = {}, items = new Map();
    let estimated = 0, unpriced = 0, lists = 0, qty = 0, paid = null, missing = 0, short = 0;
    for (const w of [...weeks].sort()) {
      const sum = weekSummary(r.id, w, { lite: true });
      lists += sum.submissions.length;
      for (const row of sum.rows) {
        const q = row.byRestaurant[r.id] || 0;
        const price = priceFor(r.id, w, row.key);
        const cost = price == null ? null : q * price;
        qty += q;
        if (cost == null) unpriced++; else estimated += cost;
        const c = (cats[row.category] ||= { qty: 0, cost: 0, unpriced: 0 });
        c.qty += q; if (cost == null) c.unpriced++; else c.cost += cost;
        const it = items.get(row.key) || items.set(row.key, { name: row.name, category: row.category, qty: 0, cost: 0, weeks: 0 }).get(row.key);
        it.qty += q; it.cost += cost || 0; it.weeks++;
      }
      const a = db.spend[`${r.id}:${w}`]?.amount;
      if (a != null) paid = (paid || 0) + a;
      for (const d of Object.values(db.deliveries[`${r.id}:${w}`] || {})) { if (d.status === 'missing') missing++; if (d.status === 'short') short++; }
    }
    return {
      id: r.id, name: r.name, lists, qty: money(qty), estimated: money(estimated), unpriced, paid: paid == null ? null : money(paid), missing, short,
      categories: Object.entries(cats).map(([name, c]) => ({ name, qty: money(c.qty), cost: money(c.cost), unpriced: c.unpriced })).sort((a, b) => b.cost - a.cost || b.qty - a.qty),
      top: [...items.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name)).slice(0, 10).map((x) => ({ ...x, qty: money(x.qty), cost: money(x.cost) })),
    };
  });
  const out = { month, weeks: [...weeks].sort(), restaurants };
  if (withPrev) {
    const prev = monthReport(prevMonth(month), false, rids);
    out.previous = { month: prev.month, restaurants: Object.fromEntries(prev.restaurants.map((r) => [r.id, { estimated: r.estimated, paid: r.paid, qty: r.qty, lists: r.lists }])) };
  }
  return out;
}
function reportMonths(rids) {
  const ms = new Set();
  for (const x of db.submissions) if (rids.includes(x.restaurantId)) ms.add(x.week.slice(0, 7));
  ms.add(isoDate(new Date()).slice(0, 7));
  return [...ms].sort().reverse();
}

// ---------- order-day reminders (phone notifications) ----------
/** Minutes until a restaurant's next automatic send, or null without an order day. */
function minutesToOrder(rid, now = new Date()) {
  const od = db.orderDays[rid];
  if (!od) return null;
  const t = localNow(od.tz, now);
  const toMin = (hm) => { const [h, m] = hm.split(':').map(Number); return h * 60 + m; };
  let mins = ((od.day - t.day + 7) % 7) * 1440 + toMin(od.time) - toMin(t.time);
  if (mins < 0 || (mins === 0 && db.autoSent[rid] === t.date)) mins += 7 * 1440;
  return mins;
}
const leftText = (mins) => mins >= 120 ? `${Math.round(mins / 60)} hours` : mins >= 60 ? '1 hour' : `${Math.max(1, mins)} minutes`;
/** The key pair that signs notifications (VAPID), made once and kept in data.json. */
function vapid() {
  if (!db.vapid) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    db.vapid = { publicKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(-65).toString('base64url'), privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    save();
  }
  return db.vapid;
}
/**
 * Wake one phone. No message travels with it (so nothing needs encrypting): the phone
 * asks /api/push/message what to show.
 */
async function pushTo(sub) {
  // The phone app: Google or Apple delivers it, with the message itself.
  if (sub.platform) return nativePush.send(sub, reminderMessage(sub.rid));
  const { publicKey, privateKey } = vapid();
  const aud = new URL(sub.endpoint).origin;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ typ: 'JWT', alg: 'ES256' })}.${b64({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: auth.APP_URL.startsWith('https://') ? auth.APP_URL : 'mailto:owner@example.com' })}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const r = await fetch(sub.endpoint, { method: 'POST', headers: { TTL: '21600', Urgency: 'high', Authorization: `vapid t=${unsigned}.${sig}, k=${publicKey}`, 'Content-Length': '0' }, signal: AbortSignal.timeout(10000) });
  return r.status;
}
/**
 * Notify every phone signed up for a restaurant (a job in the queue: see the 'remind' job).
 * Phones that unsubscribed are forgotten.
 */
const subKey = (x) => `${x.rid}|${x.endpoint || ''}|${x.token || ''}`;
async function remindRestaurant(rid) {
  const subs = db.pushSubs.filter((x) => x.rid === rid);
  let sent = 0, failed = 0;
  const gone = new Set();
  // Sending takes a moment per phone: done without the write lock, so changes aren't held up.
  await Promise.all(subs.map(async (x) => {
    try {
      const st = await pushTo(x);
      if (st === 404 || st === 410) { gone.add(subKey(x)); failed++; } else if (st < 300) sent++; else failed++;
    } catch { failed++; }
  }));
  if (gone.size) await store.exclusive(() => { db.pushSubs = db.pushSubs.filter((y) => !gone.has(subKey(y))); save(); });
  return { sent, failed, phones: subs.length };
}
/** Every minute: remind staff once per order, when it is within the owner's chosen hours. */
async function checkReminders(now = new Date()) {
  for (const r of db.restaurants) {
    const hours = db.reminders[r.id];
    const mins = minutesToOrder(r.id, now);
    if (!hours || mins == null || mins > hours * 60 || mins <= 0) continue;
    const key = new Date(now.getTime() + mins * 60000).toISOString().slice(0, 16); // the order it is for
    if (db.reminded[r.id] === key) continue;
    db.reminded[r.id] = key;
    save();
    // The phones are sent to in the background (once, by whichever copy of the app is free).
    if (db.pushSubs.some((x) => x.rid === r.id)) await jobs.enqueue('remind', { rid: r.id }, { businessId: r.id, dedupe: `remind:${r.id}:${key}` });
  }
}
/** What a reminder says, worked out when the phone asks. */
function reminderMessage(rid) {
  const r = findRestaurant(rid);
  const mins = minutesToOrder(rid);
  const b = getBoard(rid, orderWeekFor(rid) || nextWeekStart());
  const n = b ? Object.keys(b.lines).length : 0;
  return {
    title: mins == null ? `${db.restaurants.length > 1 && r?.name || 'Supply list'}: time to add what's running low` : `⏰ ${db.restaurants.length > 1 && r?.name ? r.name + ' order' : 'The order'} goes out in ${leftText(mins)}`,
    body: `${n ? `${n} item${n === 1 ? ' is' : 's are'} on the list so far.` : 'Nothing is on the list yet.'} Add anything that's running low before it's sent.`,
    url: '/' + rid,
  };
}

// ---------- routes ----------
// ---------- the platform page ----------
/** Every business with its owner and how much it is used, and every staff account. */
function platformOverview() {
  const users = (db.users || []);
  const staffOf = (bid) => users.filter((u) => u.businessId === bid && !u.disabled && !u.test);
  const businesses = db.businesses.map((b) => {
    const o = db.owners.find((x) => x.id === b.ownerId) || db.owners.find((x) => x.businessId === b.id);
    const last = db.activity.find((a) => a.rid === b.id);
    return {
      id: b.id, code: b.code, name: b.name, type: b.type, createdAt: b.createdAt || null, closed: !!b.closed,
      owner: o ? { name: `${o.firstName} ${o.lastName}`, email: o.email, createdAt: o.createdAt || null, lastLoginAt: o.lastLoginAt || null } : null,
      staff: staffOf(b.id).length,
      items: db.items.filter((i) => i.active !== false && (i.restaurants || []).includes(b.id)).length,
      lists: db.submissions.filter((x) => x.restaurantId === b.id).length,
      lastActivityAt: last?.at || null,
    };
  }).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const bizById = new Map(db.businesses.map((b) => [b.id, b]));
  const staff = users.map((u) => {
    const b = bizById.get(u.businessId);
    return { id: u.id, name: u.name || '', username: u.username, business: b ? { name: b.name, code: b.code } : null, createdAt: u.createdAt || null, lastLoginAt: u.lastLoginAt || null, disabled: !!u.disabled, test: !!u.test };
  }).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const real = staff.filter((u) => !u.test);
  return {
    totals: { businesses: businesses.length, owners: db.owners.length, staff: real.filter((u) => !u.disabled).length, newThisWeek: businesses.filter((b) => b.createdAt && Date.now() - Date.parse(b.createdAt) < 7 * 864e5).length },
    businesses, staff,
    storage: store.enabled
      ? { mode: 'PostgreSQL database', ok: store.status().ok, lastSavedAt: store.status().lastSavedAt }
      : { mode: 'data.json file', ok: storageWritable(), permanent: !STORAGE_NOT_PERMANENT },
  };
}
// Changes made from the platform page show up in the business's activity as this.
const SUPPORT = 'Supply List support';
/** Manage one staff account from the platform page. Returns [status, body]. */
async function platformStaff(action, body) {
  const users = (db.users ||= []);
  const u = users.find((x) => x.id === String(body.id || ''));
  if (!u) return [404, { error: 'No such staff account' }];
  if (u.test) return [400, { error: 'The admin/admin test account is turned on and off with TEST_ACCOUNT_BUSINESS_ID in Railway.' }];
  const who = u.name || u.username;
  const note = (rid, what, extra = {}) => rid && logActivity(rid, SUPPORT, 'staff-support', { what, staff: who, ...extra });
  const signOut = () => { u.tokenVersion = (u.tokenVersion || 0) + 1; };
  if (action === 'suspend') {
    const on = !!body.suspended;
    if (!!u.disabled === on) return [200, { ok: true }];
    if (!on && u.businessId && !db.businesses.some((b) => b.id === u.businessId)) return [409, { error: 'Their business no longer exists. Move them to another business first.' }];
    const err = accounts.setSuspended(u.id, on, 'support');
    if (err) return [err.status, { error: err.error }];
    note(u.businessId, on ? 'suspended' : 'reactivated');
  } else if (action === 'password') {
    const err = await accounts.resetPassword(u.id, body.password);
    if (err) return [400, { error: err }];
    note(u.businessId, 'password');
  } else if (action === 'move') {
    const to = owners.findByCode(body.businessCode);
    if (!to) return [400, { error: 'No open business has that ID (it looks like ABCD-2345).' }];
    if (to.id === u.businessId) return [400, { error: `${who} is already in ${to.name}.` }];
    const from = db.businesses.find((b) => b.id === u.businessId);
    u.businessId = to.id; delete u.restaurants; signOut();
    note(from?.id, 'moved-out', { to: to.name });
    note(to.id, 'moved-in', { from: from?.name || null });
  } else if (action === 'delete') {
    if (String(body.confirm || '') !== u.username) return [400, { error: `Type the username (${u.username}) to confirm` }];
    db.users = users.filter((x) => x !== u);
    note(u.businessId, 'deleted');
  } else return [404, { error: 'Not found' }];
  save();
  return [200, { ok: true }];
}

/** A business by its business ID (closed ones too): the platform can look at any. */
const platformFind = (code) => { const n = owners.normCode(code); return n.length === 8 ? db.businesses.find((b) => owners.normCode(b.code) === n) || null : null; };
const staffRow = (u) => ({ id: u.id, name: u.name || '', username: u.username, createdAt: u.createdAt || null, lastLoginAt: u.lastLoginAt || null, disabled: !!u.disabled, suspendedBy: u.disabled ? u.suspendedBy || null : null, addedBy: u.addedBy || null, test: !!u.test });
/** Everything about one business: owner, staff, inventory, suppliers, sent lists, what's on the board, activity. */
function platformBusinessDetail(b) {
  const rid = b.id;
  const o = db.owners.find((x) => x.id === b.ownerId) || db.owners.find((x) => x.businessId === rid);
  const suppliers = db.suppliers.filter((x) => supplierIn(x, [rid]));
  const supName = new Map(suppliers.map((x) => [x.id, x.name]));
  const items = db.items.filter((i) => i.active && (i.restaurants || []).includes(rid))
    .map((i) => ({ id: i.id, name: i.name, category: i.category || 'Other', price: i.price ?? null, supplier: supName.get(i.supplierId) || null }))
    .sort((a, c) => a.category.localeCompare(c.category) || a.name.localeCompare(c.name));
  const nameOf = new Map(db.items.map((i) => [i.id, i.name]));
  const lists = db.submissions.filter((x) => x.restaurantId === rid).sort((a, c) => c.submittedAt.localeCompare(a.submittedAt)).slice(0, 200)
    .map((x) => ({ id: x.id, week: x.week, by: x.employee, submittedAt: x.submittedAt, note: x.note || '', items: x.items.map((l) => ({ name: l.name || nameOf.get(l.itemId) || 'Item', qty: l.qty, note: l.note || '', by: l.by || '' })) }));
  const week = orderWeekFor(rid) || nextWeekStart();
  const board = getBoard(rid, week);
  const staff = (db.users || []).filter((u) => u.businessId === rid && !(u.test && u.disabled)).map(staffRow).sort((a, c) => a.name.localeCompare(c.name));
  return {
    business: { id: rid, code: b.code, name: b.name, type: b.type, createdAt: b.createdAt || null, closed: !!b.closed, orderDay: db.orderDays[rid] || null },
    owner: o ? { name: `${o.firstName} ${o.lastName}`, email: o.email, createdAt: o.createdAt || null, lastLoginAt: o.lastLoginAt || null } : null,
    staff, items,
    suppliers: suppliers.map((x) => ({ id: x.id, name: x.name, whatsapp: x.whatsapp || '', website: x.website || '', note: x.note || '', items: items.filter((i) => i.supplier === x.name).length })),
    board: { week, lines: board ? Object.values(board.lines).map((l) => ({ name: l.name || nameOf.get(l.itemId) || 'Item', qty: l.qty, note: l.note || '', by: l.by || '' })) : [] },
    lists,
    activity: db.activity.filter((a) => a.rid === rid).slice(0, 300),
  };
}
/** The platform looks after one business: add staff, add / change / remove items. Returns [status, body]. */
async function platformBusiness(m, b, sub, body) {
  const rid = b.id;
  if (m === 'GET' && sub === '') return [200, platformBusinessDetail(b)];
  if (m === 'POST' && sub === '/staff') {
    const r = await accounts.addAccount({ name: body.name, username: body.username, password: body.password, businessId: rid, addedBy: SUPPORT });
    if (r.error) return [r.status, { error: r.error }];
    logActivity(rid, SUPPORT, 'staff-support', { what: 'added', staff: r.user.name });
    save();
    return [200, { account: r.user }];
  }
  const here = (i) => i.active && (i.restaurants || []).includes(rid);
  if (m === 'POST' && sub === '/items') {
    const name = cleanStr(body.name, 80), category = cleanStr(body.category, 60) || 'Other';
    if (!name) return [400, { error: 'Item name is required' }];
    if (db.items.some((i) => here(i) && sameName(i.name, name))) return [409, { error: 'That item already exists' }];
    const price = cleanMoney(body.price);
    if (price === undefined) return [400, { error: 'Enter a price, e.g. 12.50' }];
    const item = { id: newId(), name, category, unit: '', restaurants: [rid], active: true, ...(price != null && { price }) };
    db.items.push(item);
    logActivity(rid, SUPPORT, 'item-added', { item: name });
    save();
    return [200, { item }];
  }
  const im = /^\/items\/([a-f0-9]+)$/.exec(sub);
  if (im) {
    const item = db.items.find((i) => i.id === im[1] && here(i));
    if (!item) return [404, { error: 'That item is not in this business' }];
    if (m === 'PUT') {
      const before = { name: item.name, category: item.category, price: item.price ?? null };
      const name = body.name !== undefined ? cleanStr(body.name, 80) : item.name;
      if (!name) return [400, { error: 'Item name is required' }];
      if (!sameName(name, item.name) && db.items.some((i) => i !== item && here(i) && sameName(i.name, name))) return [409, { error: 'Another item already has that name' }];
      let price = item.price ?? null;
      if (body.price !== undefined) { price = cleanMoney(body.price); if (price === undefined) return [400, { error: 'Enter a price, e.g. 12.50' }]; }
      item.name = name;
      if (body.category !== undefined) item.category = cleanStr(body.category, 60) || 'Other';
      if (price == null) delete item.price; else item.price = price;
      const changes = [before.name !== item.name && `was “${before.name}”`, before.category !== item.category && `category ${item.category}`, before.price !== (item.price ?? null) && `price ${item.price ?? 'none'}`].filter(Boolean).join(', ');
      if (changes) logActivity(rid, SUPPORT, 'item-changed', { item: item.name, changes });
      save();
      return [200, { item }];
    }
    if (m === 'DELETE') {
      item.active = false; // hidden, like the admin console does: old lists still show it
      logActivity(rid, SUPPORT, 'item-removed', { item: item.name });
      save();
      return [200, { ok: true }];
    }
  }
  return [404, { error: 'Not found' }];
}

async function platformApi(req, res, m, p, body) {
  if (m === 'GET' && p === '/api/platform/overview') return send(res, 200, platformOverview());
  // Speed: p50/p95/p99 per route and the slowest recent requests, with the business's name.
  if (m === 'GET' && p === '/api/platform/latency') {
    // Every copy's timings together (each copy shares its own every 30 seconds).
    const others = store.enabled ? (await copies()).filter((c) => c.id !== cluster.ID && c.metrics).map((c) => c.metrics) : [];
    const r = others.length ? metrics.combine([metrics.snapshot(), ...others]) : metrics.report();
    r.copies = 1 + others.length;
    const nameOf = (id) => { const b = id && db.businesses.find((x) => x.id === id); return b ? { name: b.name, code: b.code } : null; };
    return send(res, 200, { ...r, slowest: r.slowest.map((x) => ({ ...x, business: nameOf(x.business) })), tracing: tracing.ENABLED });
  }
  const bm = /^\/api\/platform\/business\/([A-Za-z0-9-]{8,9})(\/[\w/-]*)?$/.exec(p);
  if (bm) {
    const b = platformFind(bm[1]);
    if (!b) return fail(res, 404, 'No business has that ID');
    const [status, out] = await platformBusiness(m, b, bm[2] || '', body);
    return send(res, status, out);
  }
  // Everything happening on the platform, newest first (each business's activity, together).
  if (m === 'GET' && p === '/api/platform/activity') {
    const biz = new Map(db.businesses.map((b) => [b.id, { name: b.name, code: b.code }]));
    // Paged (100 at a time, "before" = the time of the last one shown), filtered here so search
    // covers the whole history, not only the page on screen.
    const u = new URL(req.url, 'http://x');
    const q = String(u.searchParams.get('q') || '').trim().toLowerCase(), code = u.searchParams.get('biz') || '', kind = u.searchParams.get('kind') || '';
    const ACCESS = ['signed-in', 'staff-registered', 'staff-joined', 'business-registered', 'staff-account', 'staff-support'];
    const list = db.activity.filter((a) => {
      const b = biz.get(a.rid);
      return (!code || b?.code === code) && (!kind || (kind === 'access') === ACCESS.includes(a.type)) && activityMatches(a, q, [b?.name, b?.code]);
    });
    const { page, more } = pageOf(list, u, { def: 100, max: ACTIVITY_MAX });
    return send(res, 200, { activity: page.map((a) => ({ ...a, business: biz.get(a.rid) || null })), more });
  }
  const sm = /^\/api\/platform\/staff\/(suspend|password|move|delete)$/.exec(p);
  if (m === 'POST' && sm) { const [status, out] = await platformStaff(sm[1], body); return send(res, status, out); }
  if (m === 'GET' && p === '/api/platform/backups') return send(res, 200, { backups: await backups.list(), keep: backups.KEEP, where: store.enabled ? 'database' : 'file' });
  if (m === 'POST' && p === '/api/platform/backups') {
    // Made in the background: the page follows the job and shows the backup when it's there.
    return send(res, 202, { job: await jobs.enqueue('backup', { reason: 'manual' }, { maxAttempts: 2 }) });
  }
  // The job queue: what's waiting, running, done and failed (and trying a failed one again).
  if (m === 'GET' && p === '/api/platform/jobs') return send(res, 200, await jobs.list({ limit: 50 }), { 'Cache-Control': 'no-store' });
  const jr = /^\/api\/platform\/jobs\/(\d{1,18})\/retry$/.exec(p);
  if (m === 'POST' && jr) {
    const j = await jobs.retry(jr[1]);
    return j ? send(res, 200, { job: j }) : fail(res, 404, 'That job is not waiting to be tried again');
  }
  // Copies of the app running now (and which one runs the scheduled work).
  if (m === 'GET' && p === '/api/platform/copies') return send(res, 200, { copies: await copies(), me: cluster.ID }, { 'Cache-Control': 'no-store' });
  const dl = /^\/api\/platform\/backups\/([\w.-]+)\/download$/.exec(p);
  if (m === 'GET' && dl) {
    const buf = await backups.file(dl[1]);
    if (!buf) return fail(res, 404, 'That backup no longer exists');
    const b = (await backups.list()).find((x) => x.id === dl[1]);
    const name = `supply-list-backup-${(b?.createdAt || new Date().toISOString()).slice(0, 16).replace(/[:T]/g, '-')}.json.gz`;
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${name}"`, 'Content-Length': buf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(buf);
  }
  const rs = /^\/api\/platform\/backups\/([\w.-]+)\/restore$/.exec(p);
  if (m === 'POST' && rs) {
    if (body.confirm !== 'RESTORE') return fail(res, 400, 'Type RESTORE to confirm');
    const data = await backups.read(rs[1]);
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.items)) return fail(res, 404, 'That backup no longer exists or cannot be read');
    // Keep what is there now, in case this was the wrong backup.
    if (store.enabled) await store.flush();
    const before = await backups.create(db, 'before-restore');
    // Platform sign-ins aren't business data: they stay as they are now.
    const keep = { platformAdmins: db.platformAdmins, platformSecret: db.platformSecret };
    db = data;
    for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete db[k]; else db[k] = v; }
    migrate();
    save();
    syncTestAccount();
    if (store.enabled) await store.flush();
    console.log(`Restored the backup ${rs[1]} (the data before it is the backup ${before.id}).`);
    return send(res, 200, { ok: true, before, backups: await backups.list() });
  }
  return fail(res, 404, 'Not found');
}

async function api(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  // The owner (admin console) can also use the staff app for their own business.
  const ownerSess = owners.session(req);
  const owner = ownerSess?.owner || null;
  const user = auth.getUser(req) || accounts.getUser(req) || (owner && { owner: true, id: owner.id, name: `${owner.firstName} ${owner.lastName}`, restaurants: [owner.businessId] });
  // Errors in the pages themselves (a script that broke on someone's phone) are written to the
  // server log, so they can be found and fixed. Limited like any other request; nothing is kept.
  if (m === 'POST' && p === '/api/client-error') {
    let b = {}; try { b = await readBody(req, 8000) || {}; } catch {}
    log.warn('Error in the page', { page: String(b.page || '').slice(0, 120), message: String(b.message || '').slice(0, 300), source: String(b.source || '').slice(0, 200),
      ...(Number(b.line) && { line: Number(b.line) }), stack: String(b.stack || '').slice(0, 1500), ua: String(req.headers['user-agent'] || '').slice(0, 160) });
    return send(res, 204, '');
  }
  // A job the page started (a test reminder, a backup): how it is going.
  const jm = /^\/api\/jobs\/(\d{1,18})$/.exec(p);
  if (m === 'GET' && jm) {
    const j = await jobs.get(jm[1]);
    const mine = j && j.businessId && (owner?.businessId === j.businessId || user?.businessId === j.businessId || (auth.usesOktaForAdmin() && auth.isAdminUser(user)));
    if (!j || !(mine || platform.session(req)?.admin)) return fail(res, 404, 'No such job');
    return send(res, 200, { job: j }, { 'Cache-Control': 'no-store' });
  }
  // Logs and timings say which business a request was for (an id, not a name or an email).
  const business = owner?.businessId || user?.businessId || user?.restaurants?.[0] || null;
  if (business) log.set({ business });
  // Using the app keeps the session alive; background polling (X-Background) does not.
  if (user?.account && !req.headers['x-background']) accounts.refresh(req, res);
  const needLogin = () => send(res, 401, accounts.timedOut(req)
    ? { error: 'You were signed out after a while without using the app. Please sign in again.', login: true, expired: true }
    : { error: 'Please sign in', login: true });

  // Requests that change data must be JSON. Browsers can't send that from another
  // site without permission, so sign-in cookies can't be misused (CSRF).
  if (m !== 'GET' && m !== 'HEAD' && !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
    return fail(res, 415, 'Expected JSON');
  }

  // Public endpoints
  if (m === 'GET' && p === '/api/config') {
    // With an order day set, staff start on the board for the next order still to be made.
    const rid = findRestaurant(url.searchParams.get('r'))?.id;
    return send(res, 200, { version: VERSION, catalogVersion: catalogVersion(), sentEditMinutes: SENT_EDIT_MINUTES, about: (rid && db.aboutBy[rid]) || db.about, nextWeek: (rid && orderWeekFor(rid)) || nextWeekStart(), firstWeek: thisWeekStart(), lastWeek: weekStartOf(thisWeekStart(), MAX_WEEKS_AHEAD), needsStaffCode: !!STAFF_CODE && !user });
  }
  if (m === 'GET' && p === '/api/restaurants') {
    // Only the business(es) this visitor belongs to: business names are never listed to strangers.
    const allowed = allowedRestaurants(user);
    const open = !user && !(auth.staffNeedsLogin() || accounts.REQUIRED);
    const list = db.restaurants.filter((r) => (allowed ? allowed.includes(r.id) : open || (user && !user.account && !user.owner)));
    return send(res, 200, { restaurants: list.map(({ id, name }) => ({ id, name, ...(db.brandBy[id] && { brand: db.brandBy[id] }) })) });
  }
  if (m === 'GET' && p === '/api/me') {
    return send(res, 200, {
      sso: auth.enabled, staffNeedsLogin: auth.staffNeedsLogin() || accounts.REQUIRED, adminUsesOkta: auth.usesOktaForAdmin(),
      accounts: true, needsStaffCode: !!STAFF_CODE,
      sessionIdleMinutes: accounts.IDLE_MINUTES, adminIdleMinutes: ADMIN_IDLE_MINUTES,
      user: user && { email: user.account || user.owner ? null : user.email, username: user.username || null, account: !!user.account, owner: !!user.owner, name: user.name, restaurants: allowedRestaurants(user) },
      isAdmin: auth.usesOktaForAdmin() && auth.isAdminUser(user),
    });
  }

  // An uploaded inventory file is larger than other requests: only for a signed-in owner or admin.
  const bigBody = p.startsWith('/api/admin/items/import') && (owner || user) ? (p.endsWith('/preview') ? 7 * 1024 * 1024 : 2 * 1024 * 1024) : p === '/api/admin/receipts' && (owner || user) ? 2.2 * 1024 * 1024 : MAX_BODY;
  let body = m === 'GET' || m === 'HEAD' ? {} : await readBody(req, bigBody);
  if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
  const rParam = String(url.searchParams.get('r') || body.restaurant || '').toLowerCase();

  // Owners: register a business, sign in and out (the admin console).
  if (p.startsWith('/api/owner/')) {
    const ctx = { send, fail, ip: clientIp(req), createPlace, onRegistered: (o, b) => logActivity(b.id, `${o.firstName} ${o.lastName}`, 'business-registered', { name: b.name }),
      onSignIn: (o) => { if (o.businessId) { logActivity(o.businessId, `${o.firstName} ${o.lastName}`, 'signed-in', { role: 'owner' }); save(); } } };
    if (await owners.handle(req, res, m, p, body, ctx)) return;
    return fail(res, 404, 'Not found');
  }

  // The platform page: every business and staff account, and the backups. Its own sign-in
  // (platform.js), separate from restaurant owners: an owner's sign-in never opens it.
  if (p.startsWith('/api/platform/')) {
    if (await platform.handle(req, res, m, p, body, { send, fail, ip: clientIp(req) })) return;
    const ps = platform.session(req);
    if (!ps?.admin) return send(res, 401, { error: ps?.expired ? `Signed out after ${platform.IDLE_MINUTES} minutes without use. Please sign in again.` : 'Please sign in', platform: true });
    platform.refresh(res, ps);
    return platformApi(req, res, m, p, body);
  }

  // Staff accounts: register, sign in, sign out
  if (m === 'POST' && p.startsWith('/api/account/')) {
    const ctx = { send, fail, ip: clientIp(req), staffCodeOk: (code) => !STAFF_CODE || safeEqual(code || '', STAFF_CODE), findBusiness: owners.findByCode, businessName: (code) => owners.findByCode(code)?.name || null,
      onEvent: (u, type) => { if (u.businessId) { logActivity(u.businessId, u.name || u.username, type, { role: 'staff', username: u.username }); save(); } } };
    if (await accounts.handle(req, res, p, body, ctx)) return;
    return fail(res, 404, 'Not found');
  }
  // The home page after signing in: each restaurant with how its board is doing.
  if (m === 'GET' && p === '/api/home') {
    if ((auth.staffNeedsLogin() || accounts.REQUIRED) && !user) return needLogin();
    const allowed = allowedRestaurants(user);
    const list = db.restaurants.filter((r) => !allowed || allowed.includes(r.id)).map((r) => {
      const week = orderWeekFor(r.id) || nextWeekStart();
      const b = getBoard(r.id, week);
      const last = db.submissions.filter((x) => x.restaurantId === r.id).sort((a, c) => c.submittedAt.localeCompare(a.submittedAt))[0];
      return { id: r.id, name: r.name, week, onBoard: b ? Object.keys(b.lines).length : 0, orderDay: db.orderDays[r.id] || null, lastSentAt: last?.submittedAt || null, lastSentBy: last?.employee || null };
    });
    return send(res, 200, { restaurants: list, linked: !!allowed?.length || !allowed });
  }

  // Phone notifications. The key and the message are public: a phone asks with its own
  // (secret) subscription address, and gets only its restaurant's reminder.
  if (m === 'GET' && p === '/api/push/key') return send(res, 200, { key: vapid().publicKey });
  if (m === 'GET' && p === '/api/push/message') {
    const sub = db.pushSubs.find((x) => x.endpoint === url.searchParams.get('endpoint'));
    return send(res, 200, sub ? reminderMessage(sub.rid) : { title: 'Supply list', body: 'Order day is coming up. Add anything that is running low.', url: '/' });
  }
  if (m === 'POST' && p === '/api/push/unsubscribe') {
    const endpoint = typeof body.endpoint === 'string' && body.endpoint, token = typeof body.token === 'string' && body.token;
    db.pushSubs = db.pushSubs.filter((x) => !(endpoint && x.endpoint === endpoint) && !(token && x.token === token));
    save();
    return send(res, 200, { ok: true });
  }

  // Staff endpoints
  if (!p.startsWith('/api/admin/')) {
    if ((auth.staffNeedsLogin() || accounts.REQUIRED) && !user) return needLogin();
    const rid = findRestaurant(rParam)?.id;
    if (!rid) return fail(res, 400, 'Unknown restaurant');
    const allowed = allowedRestaurants(user);
    if (allowed && !allowed.includes(rid)) {
      return fail(res, 403, user?.account ? 'Your account is not part of this business. Join with your business ID on the home page.' : allowed.length ? `Your Okta account can only send lists for ${allowed.map(restaurantName).join(', ')}` : 'Your Okta account is not in a restaurant group. Ask the owner to add you.');
    }
    // With Okta, the staff code isn't needed: the sign-in already proves who they are.
    const staffCodeOk = (code) => !STAFF_CODE || !!user || safeEqual(code || '', STAFF_CODE);

    if (m === 'POST' && p === '/api/push/subscribe') {
      const endpoint = String(body.endpoint || '');
      let ok = false;
      try { ok = new URL(endpoint).protocol === 'https:' && endpoint.length < 1000; } catch {}
      if (!ok) return fail(res, 400, 'This phone could not turn on notifications');
      db.pushSubs = db.pushSubs.filter((x) => x.endpoint !== endpoint);
      db.pushSubs.push({ endpoint, rid, who: user ? user.name : cleanStr(body.employee, 60), at: new Date().toISOString() });
      if (db.pushSubs.length > 500) db.pushSubs = db.pushSubs.slice(-500);
      save();
      return send(res, 200, { ok: true, reminderHours: db.reminders[rid] || null });
    }
    // The phone app: its Google (Android) or Apple (iPhone) notification token.
    if (m === 'POST' && p === '/api/push/native') {
      const platform = body.platform, token = body.token;
      if (!nativePush.validToken(platform, token)) return fail(res, 400, 'This phone could not turn on notifications');
      db.pushSubs = db.pushSubs.filter((x) => x.token !== token);
      db.pushSubs.push({ platform, token, rid, who: user ? user.name : cleanStr(body.employee, 60), at: new Date().toISOString() });
      if (db.pushSubs.length > 500) db.pushSubs = db.pushSubs.slice(-500);
      save();
      return send(res, 200, { ok: true, reminderHours: db.reminders[rid] || null, ready: nativePush.ready()[platform] });
    }
    if (m === 'GET' && p === '/api/suppliers') {
      // Where staff can sign in to order: just names and websites.
      return send(res, 200, { suppliers: db.suppliers.filter((x) => x.website && supplierIn(x, [rid])).map(({ id, name, website }) => ({ id, name, website })) });
    }
    if (m === 'GET' && p === '/api/catalog') {
      const usual = usualAmounts(rid, orderWeekFor(rid) || nextWeekStart());
      return send(res, 200, { items: db.items.filter((i) => i.active && i.restaurants.includes(rid)).map(({ id, name, category, unit }) => ({ id, name, category, unit, ...(usual[id] && { usual: usual[id] }) })) });
    }
    if (m === 'GET' && p === '/api/my-lists') {
      // Every list sent for this restaurant, newest first: everyone sees the same.
      if (!staffCodeOk(url.searchParams.get('code'))) return fail(res, 403, 'Wrong staff code');
      // Paged: 10 at a time ("before" = submittedAt of the last one shown), up to 60 in all.
      const all = db.submissions.filter((s) => s.restaurantId === rid)
        .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt)).slice(0, 60);
      const { page, more } = pageOf(all, url, { def: 10, max: 60, at: (s) => s.submittedAt });
      const lists = page
        .map((s) => ({ id: s.id, week: s.week, employee: s.employee, items: s.items, note: s.note, submittedAt: s.submittedAt, updatedAt: s.updatedAt, editedBy: s.editedBy || null, editUntil: editUntil(s), canEdit: canStillEdit(s), ...listProgress(rid, s) }));
      // "Your usual items" are worked out here from all of them, so the phone needs only a page.
      let usual;
      if (!url.searchParams.get('before')) {
        const count = new Map(), last = new Map();
        for (const s of [...all].reverse()) for (const it of s.items || []) {
          if (!it.itemId) continue;
          count.set(it.itemId, (count.get(it.itemId) || 0) + 1); last.set(it.itemId, it.qty);
        }
        usual = [...count].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([itemId, n]) => ({ itemId, n, qty: last.get(itemId) }));
      }
      return send(res, 200, { lists, more, total: all.length, usual });
    }
    if (m === 'POST' && (p === '/api/sent/delete' || p === '/api/sent/restore')) {
      // Staff can delete a sent list (until its week is over), and undo that.
      if (!staffCodeOk(body.code)) return fail(res, 403, 'Wrong staff code');
      const by = user ? user.name : cleanStr(body.employee, 60);
      if (!by) return fail(res, 400, 'Please enter your name');
      if (p === '/api/sent/delete') {
        const sub = db.submissions.find((s) => s.id === body.id && s.restaurantId === rid);
        if (!sub) return fail(res, 404, 'That list was already removed');
        if (sub.week < thisWeekStart()) return fail(res, 400, "That week is over, so its list can't be deleted here. The owner can delete it.");
        if (!canStillEdit(sub)) return fail(res, 403, tooLateMsg('deleted'));
        db.submissions = db.submissions.filter((s) => s !== sub);
        // Kept for a while so "Undo" works; only the last 50 are kept.
        db.deleted = [{ ...sub, deletedAt: new Date().toISOString(), deletedBy: by }, ...db.deleted].slice(0, 50);
        logActivity(rid, by, 'delete-sent', { n: sub.items.length, week: sub.week, sentBy: sub.employee });
      } else {
        const del = db.deleted.find((s) => s.id === body.id && s.restaurantId === rid);
        if (!del) return fail(res, 404, "That list can't be brought back");
        const { deletedAt, deletedBy, ...sub } = del;
        db.deleted = db.deleted.filter((s) => s !== del);
        db.submissions.push(sub);
        logActivity(rid, by, 'restore-sent', { n: sub.items.length, week: sub.week });
      }
      save();
      return send(res, 200, { ok: true });
    }
    if (m === 'POST' && p === '/api/sent/update') {
      // Change a list that was already sent (add more, change amounts), while its week isn't over.
      if (!staffCodeOk(body.code)) return fail(res, 403, 'Wrong staff code');
      const by = user ? user.name : cleanStr(body.employee, 60);
      if (!by) return fail(res, 400, 'Please enter your name');
      const sub = db.submissions.find((s) => s.id === body.id && s.restaurantId === rid);
      if (!sub) return fail(res, 404, 'That list was removed');
      if (sub.week < thisWeekStart()) return fail(res, 400, "That week is over, so its list can't be changed");
      if (!canStillEdit(sub)) return fail(res, 403, tooLateMsg('changed'));
      const items = normaliseLines(body.items, rid, by);
      const note = cleanStr(body.note, 500);
      if (!items.length && !note) return fail(res, 400, 'The list is empty. Ask the owner to delete it instead.');
      Object.assign(sub, { items, note, updatedAt: new Date().toISOString(), editedBy: by });
      logActivity(rid, by, 'edit-sent', { n: items.length, week: sub.week, sentBy: sub.employee });
      save();
      return send(res, 200, { ok: true });
    }
    if (m === 'GET' && p === '/api/my-list') {
      const employee = user ? user.name : cleanStr(url.searchParams.get('employee'), 60);
      const week = url.searchParams.get('week');
      if (!staffCodeOk(url.searchParams.get('code'))) return fail(res, 403, 'Wrong staff code');
      if (!employee || !isWeek(week)) return fail(res, 400, 'Name and week are required');
      const key = user ? user.email : employee.toLowerCase();
      const mine = db.submissions.filter((s) => s.restaurantId === rid && ownerKey(s) === key);
      const current = mine.find((s) => s.week === week) || null;
      const previous = mine.filter((s) => s.week < week).sort((a, b) => b.week.localeCompare(a.week))[0] || null;
      return send(res, 200, { current, previous });
    }
    if (m === 'GET' && p === '/api/board') {
      const week = url.searchParams.get('week');
      if (!staffCodeOk(url.searchParams.get('code'))) return fail(res, 403, 'Wrong staff code');
      if (!isWeek(week)) return fail(res, 400, 'Invalid week');
      return send(res, 200, boardOut(rid, week));
    }
    if (m === 'POST' && (p === '/api/board' || p === '/api/board/send')) {
      if (!staffCodeOk(body.code)) return fail(res, 403, 'Wrong staff code');
      const by = user ? user.name : cleanStr(body.employee, 60);
      if (!by) return fail(res, 400, 'Please enter your name');
      if (!isOrderWeek(body.week)) return fail(res, 400, `Pick a week between this week and ${MAX_WEEKS_AHEAD} weeks ahead`);
      if (p === '/api/board') {
        if (changeBoard(rid, body.week, by, body)) save();
        return send(res, 200, boardOut(rid, body.week));
      }
      if (!sendBoard(rid, body.week, by)) return fail(res, 400, 'The board is empty');
      save();
      return send(res, 200, boardOut(rid, body.week));
    }
    if (m === 'POST' && p === '/api/submit') {
      if (!staffCodeOk(body.code)) return fail(res, 403, 'Wrong staff code');
      const employee = user ? user.name : cleanStr(body.employee, 60);
      const employeeKey = user ? user.email : employee.toLowerCase();
      const week = body.week;
      if (!employee) return fail(res, 400, 'Please enter your name');
      if (!isOrderWeek(week)) return fail(res, 400, `Pick a week between this week and ${MAX_WEEKS_AHEAD} weeks ahead`);
      const items = normaliseLines(body.items, rid);
      const note = cleanStr(body.note, 500);
      if (!items.length && !note) return fail(res, 400, 'Pick at least one item');
      const now = new Date().toISOString();
      let sub = db.submissions.find((s) => s.restaurantId === rid && s.week === week && ownerKey(s) === employeeKey);
      if (sub) Object.assign(sub, { employee, employeeKey, items, note, updatedAt: now });
      else db.submissions.push((sub = { id: newId(), restaurantId: rid, week, employee, employeeKey, items, note, submittedAt: now, updatedAt: now }));
      logActivity(rid, employee, 'send', { n: items.length, week });
      save();
      return send(res, 200, { ok: true, submission: sub });
    }
    return fail(res, 404, 'Not found');
  }

  // Owner endpoints: the signed-in owner, for their own business only.
  let scope;
  if (auth.usesOktaForAdmin() && user && !user.account && !user.owner) {
    if (!auth.isAdminUser(user)) return fail(res, 403, `${user.email} is not allowed in the admin portal`);
    scope = db.restaurants.map((r) => r.id); // Okta owners (version 1.0 setup): every restaurant
  } else {
    if (!owner) return send(res, 401, ownerSess?.expired
      ? { error: `Signed out after ${ADMIN_IDLE_MINUTES} minutes without use. Please sign in again.`, owner: true, expired: true }
      : { error: 'Please sign in', owner: true });
    owners.refresh(req, res, ownerSess);
    scope = (owner.restaurants || [owner.businessId]).filter((r) => findRestaurant(r));
  }
  const inScope = (rid) => scope.includes(rid);
  // Who made a change in the admin console, for the activity log: the owner's own name.
  const actor = owner ? `${owner.firstName} ${owner.lastName}` : (user?.name || 'Owner');
  // The demo business (admin/admin, a public password): staff accounts and settings are locked.
  if (owner?.demo && m !== 'GET' && (p.startsWith('/api/admin/accounts') || /^\/api\/admin\/(whatsapp|order-days|about|reminders|brand|receipts)(\/|$)/.test(p))) {
    return fail(res, 403, 'Staff accounts and settings are locked in the demo account');
  }
  // Nothing outside the owner's business can be read or changed, whatever the request names.
  for (const k of Object.keys(body)) if (findRestaurant(k) && !inScope(k)) return fail(res, 403, 'Not your business');
  if (body.restaurant !== undefined && String(body.restaurant).toLowerCase() !== ALL && findRestaurant(body.restaurant) && !inScope(String(body.restaurant).toLowerCase())) return fail(res, 403, 'Not your business');
  if (Array.isArray(body.restaurants) && body.restaurants.some((r) => !inScope(String(r).toLowerCase()))) return fail(res, 403, 'Not your business');

  // ?r=<business> (or "all" when an owner has several, as in the version 1.0 setup)
  const coversAll = db.restaurants.every((r) => inScope(r.id));
  const view = (!rParam || rParam === ALL) ? (scope.length === 1 ? scope[0] : coversAll ? ALL : null) : inScope(rParam) ? findRestaurant(rParam)?.id : null;
  if (rParam && rParam !== ALL && findRestaurant(rParam) && !inScope(rParam)) return fail(res, 403, 'Not your business');
  const needView = () => { if (!view) fail(res, 400, 'Unknown restaurant'); return !!view; };
  /** Which restaurants an item is for, from the owner's ticks. */
  const cleanRestaurants = (list) => (Array.isArray(list) ? [...new Set(list.map((x) => findRestaurant(x)?.id).filter((r) => r && inScope(r)))] : null);

  if (m === 'GET' && p === '/api/admin/check') {
    const business = owner ? owners.publicBusiness(owners.businessOf(owner)) : null;
    return send(res, 200, { ok: true, owner: owner && { name: `${owner.firstName} ${owner.lastName}`, firstName: owner.firstName, email: owner.email }, business, storageNotPermanent: STORAGE_NOT_PERMANENT, storageBroken: !storageWritable(), testAccount: KEEP_V1_ITEMS ? accounts.hasTestAccount() : inScope(accounts.testAccountBusiness() || ''), ...(owner?.demo && { demo: true }) });
  }
  if (m === 'GET' && p === '/api/admin/weeks') {
    if (!needView()) return;
    const rids = restaurantsIn(view);
    const counts = {};
    for (const s of db.submissions) if (rids.includes(s.restaurantId)) counts[s.week] = (counts[s.week] || 0) + 1;
    const next = nextWeekStart();
    counts[next] ||= 0;
    const weeks = Object.entries(counts).map(([week, submissions]) => ({ week, submissions })).sort((a, b) => b.week.localeCompare(a.week));
    return send(res, 200, { nextWeek: next, weeks });
  }
  if (m === 'GET' && p === '/api/admin/summary') {
    const week = url.searchParams.get('week');
    if (!needView()) return;
    if (!isWeek(week)) return fail(res, 400, 'Invalid week');
    const boards = restaurantsIn(view).map((r) => {
      const b = getBoard(r, week);
      return { restaurant: r, items: b ? Object.keys(b.lines).length : 0, updatedAt: b?.updatedAt || null, sentAt: b?.sentAt || null, sentBy: b?.sentBy || null, unsent: hasUnsent(b) };
    });
    return send(res, 200, { ...weekSummary(view, week), boards });
  }
  if (m === 'POST' && p === '/api/admin/price') {
    // Price per unit for one line of a week's list; also becomes the item's usual price.
    const { week, key } = body;
    const price = cleanMoney(body.price);
    if (!needView()) return;
    if (!isWeek(week) || typeof key !== 'string' || key.length > 200 || price === undefined) return fail(res, 400, 'Enter a price, e.g. 12.50');
    for (const r of restaurantsIn(view)) {
      const pk = `${r}:${week}`;
      db.prices[pk] ||= {};
      if (price == null) delete db.prices[pk][key]; else db.prices[pk][key] = price;
    }
    const item = db.items.find((i) => i.id === key);
    if (item && price != null) item.price = price;
    const itemName = item?.name || lineName(restaurantsIn(view), week, key) || 'an item';
    for (const r of restaurantsIn(view)) logActivity(r, actor, 'price', { item: itemName, price, week });
    save();
    return send(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/admin/spend') {
    // What was actually paid for one restaurant's week (e.g. from the receipts).
    const rid = findRestaurant(body.restaurant)?.id;
    const amount = cleanMoney(body.amount);
    if (!rid || !isWeek(body.week) || amount === undefined) return fail(res, 400, 'Enter an amount, e.g. 450.75');
    const k = `${rid}:${body.week}`;
    if (!inScope(rid)) return fail(res, 404, 'Not found');
    if (amount == null) delete db.spend[k]; else db.spend[k] = { amount, updatedAt: new Date().toISOString() };
    logActivity(rid, actor, 'spend', { amount, week: body.week });
    save();
    return send(res, 200, { ok: true });
  }
  if (m === 'GET' && p === '/api/admin/spend') {
    if (!needView()) return;
    return send(res, 200, { restaurants: restaurantsIn(view).map((r) => ({ id: r, name: restaurantName(r) })), weeks: weeklySpend(restaurantsIn(view)) });
  }
  if (m === 'GET' && p === '/api/admin/accounts') return send(res, 200, { accounts: accounts.list(scope, coversAll), required: accounts.REQUIRED, canAdd: !!owner });
  // Changes to staff accounts show in the business's activity, with who made them.
  const ownerName = actor;
  const staffNote = (u, what) => u?.businessId && logActivity(u.businessId, ownerName, 'staff-account', { what, staff: u.name || u.username });
  if (m === 'POST' && p === '/api/admin/accounts') {
    // The owner makes an account for someone, in their own business.
    if (!owner) return fail(res, 403, 'Only a business owner can add staff accounts');
    const r = await accounts.addAccount({ name: body.name, username: body.username, password: body.password, businessId: owner.businessId, addedBy: ownerName });
    if (r.error) return fail(res, r.status, r.error);
    staffNote(accounts.findUser(r.user.id), 'added');
    return send(res, 200, { account: r.user });
  }
  if (m === 'DELETE' && p === '/api/admin/accounts') {
    const id = url.searchParams.get('id'), u = accounts.findUser(id);
    if (!accounts.inBusiness(id, scope, coversAll) || !accounts.remove(id)) return fail(res, 404, 'No such account');
    if (!u.test) staffNote(u, 'deleted');
    return send(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/admin/accounts/password') {
    if (!accounts.inBusiness(body.id, scope, coversAll)) return fail(res, 404, 'No such account');
    const err = await accounts.resetPassword(body.id, body.password);
    if (err) return fail(res, 400, err);
    staffNote(accounts.findUser(body.id), 'password');
    return send(res, 200, { ok: true });
  }
  if (m === 'POST' && p === '/api/admin/accounts/suspend') {
    if (!accounts.inBusiness(body.id, scope, coversAll)) return fail(res, 404, 'No such account');
    const u = accounts.findUser(body.id), on = !!body.suspended, was = !!u.disabled;
    const err = accounts.setSuspended(body.id, on, 'owner');
    if (err) return fail(res, err.status, err.error);
    if (was !== on) staffNote(u, on ? 'suspended' : 'reactivated');
    return send(res, 200, { ok: true });
  }
  // Brand: an accent colour (from a fixed set, so white text always reads) and an optional small logo.
  if (p === '/api/admin/brand') {
    if (!view || view === ALL) return fail(res, 400, 'Pick a business first');
    if (m === 'GET') return send(res, 200, { brand: db.brandBy[view] || {}, colors: BRAND_COLORS });
    if (m === 'PUT') {
      const next = { ...(db.brandBy[view] || {}) };
      if ('color' in body) {
        if (!body.color) delete next.color;
        else if (BRAND_COLORS.some((c) => c.hex === body.color)) next.color = body.color;
        else return fail(res, 400, 'Pick one of the colours shown');
      }
      if ('logo' in body) {
        if (!body.logo) delete next.logo;
        else if (typeof body.logo === 'string' && isPhotoDataUrl(body.logo, 90 * 1024)) next.logo = body.logo;
        else return fail(res, 400, 'The logo must be a small PNG, JPG or WebP picture');
      }
      if (Object.keys(next).length) db.brandBy[view] = next; else delete db.brandBy[view];
      logActivity(view, actor, 'settings', { what: 'brand' });
      save();
      return send(res, 200, { brand: next });
    }
  }
  if (m === 'GET' && p === '/api/admin/about') return send(res, 200, { about: (view !== ALL && db.aboutBy[view]) || db.about });
  if (m === 'PUT' && p === '/api/admin/about') {
    // Each business has its own About text; the version 1.0 setup ("all") keeps the shared one.
    const target = view && view !== ALL ? (db.aboutBy[view] ||= { ...db.about }) : db.about;
    for (const [k, max] of [['app', 1500], ['contact', 120]]) {
      if (k in body) target[k] = String(body[k] ?? '').trim().slice(0, max);
    }
    for (const r of (view ? restaurantsIn(view) : scope).filter(inScope)) logActivity(r, actor, 'settings', { what: 'about' });
    save();
    return send(res, 200, { about: target });
  }
  const mine = (obj) => Object.fromEntries(Object.entries(obj).filter(([k]) => inScope(k)));
  if (m === 'GET' && p === '/api/admin/order-days') return send(res, 200, { orderDays: mine(db.orderDays), whatsapp: mine(db.whatsapp) });
  if (m === 'PUT' && p === '/api/admin/whatsapp') {
    // { cb: "+1 555 123 4567" } → digits with country code; "" or null removes it
    for (const r of db.restaurants) {
      if (!(r.id in body)) continue;
      const digits = String(body[r.id] ?? '').replace(/[\s()+.-]/g, '');
      if (!inScope(r.id)) continue;
      if (!digits) { if (db.whatsapp[r.id]) logActivity(r.id, actor, 'settings', { what: 'whatsapp', value: null }); delete db.whatsapp[r.id]; continue; }
      if (!/^\d{8,15}$/.test(digits)) return fail(res, 400, 'Enter the number with country code, e.g. +1 555 123 4567');
      if (db.whatsapp[r.id] !== digits) logActivity(r.id, actor, 'settings', { what: 'whatsapp', value: '+' + digits });
      db.whatsapp[r.id] = digits;
    }
    save();
    return send(res, 200, { whatsapp: mine(db.whatsapp) });
  }
  if (m === 'PUT' && p === '/api/admin/order-days') {
    // { cb: { day: 0-6 (Sunday = 0), time: "20:00", tz: "America/Toronto" } or null for "no automatic sending" }
    for (const r of db.restaurants) {
      if (!(r.id in body)) continue;
      const v = body[r.id];
      if (!inScope(r.id)) continue;
      if (v === null) { if (db.orderDays[r.id]) logActivity(r.id, actor, 'settings', { what: 'order-day', value: null }); delete db.orderDays[r.id]; continue; }
      const day = Number(v?.day), tz = cleanStr(v?.tz, 60) || 'UTC';
      if (!Number.isInteger(day) || day < 0 || day > 6 || !isTime(v?.time)) return fail(res, 400, 'Pick a day and a time');
      try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { return fail(res, 400, 'Unknown time zone'); }
      const was = db.orderDays[r.id];
      if (!was || was.day !== day || was.time !== v.time || was.tz !== tz) logActivity(r.id, actor, 'settings', { what: 'order-day', value: `${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][day]} ${v.time} (${tz})` });
      db.orderDays[r.id] = { day, time: v.time, tz };
      // Don't send straight away if the time already passed today.
      const t = localNow(tz);
      if (t.day === day && t.time >= v.time) db.autoSent[r.id] = t.date; else delete db.autoSent[r.id];
    }
    save();
    return send(res, 200, { orderDays: mine(db.orderDays) });
  }
  if (m === 'POST' && p === '/api/admin/purchased') {
    const { week, key, value } = body;
    if (!needView()) return;
    if (!isWeek(week) || typeof key !== 'string' || key.length > 200) return fail(res, 400, 'Invalid request');
    // Ticking in the combined view ticks it for every restaurant.
    for (const r of restaurantsIn(view)) {
      const pk = `${r}:${week}`;
      db.purchased[pk] ||= {};
      if (!!db.purchased[pk][key] !== !!value) logActivity(r, actor, 'bought', { item: db.items.find((i) => i.id === key)?.name || lineName([r], week, key) || 'an item', value: !!value, week });
      if (value) db.purchased[pk][key] = true; else delete db.purchased[pk][key];
    }
    save();
    return send(res, 200, { ok: true });
  }
  // Clear the week's list: every list staff sent for it, for the restaurant(s) in view.
  // They are kept with the deleted lists so "Undo" can bring them back.
  if (m === 'POST' && p === '/api/admin/clear-week') {
    if (!needView()) return;
    if (!isWeek(body.week)) return fail(res, 400, 'Invalid week');
    const rids = restaurantsIn(view);
    const gone = db.submissions.filter((s) => s.week === body.week && rids.includes(s.restaurantId));
    if (!gone.length) return fail(res, 400, 'There is no list to clear for that week');
    db.submissions = db.submissions.filter((s) => !gone.includes(s));
    const at = new Date().toISOString();
    db.deleted = [...gone.map((s) => ({ ...s, deletedAt: at, deletedBy: actor })), ...db.deleted].slice(0, 300);
    for (const r of rids) {
      const mine = gone.filter((s) => s.restaurantId === r);
      if (mine.length) logActivity(r, actor, 'clear-sent', { n: mine.length, week: body.week });
    }
    save();
    return send(res, 200, { cleared: gone.length, ids: gone.map((s) => s.id) });
  }
  if (m === 'POST' && p === '/api/admin/restore-lists') {
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    const back = db.deleted.filter((s) => ids.includes(s.id) && inScope(s.restaurantId) && !db.submissions.some((x) => x.id === s.id));
    if (!back.length) return fail(res, 404, "Those lists can't be brought back");
    db.deleted = db.deleted.filter((s) => !back.includes(s));
    for (const { deletedAt, deletedBy, ...sub } of back) db.submissions.push(sub);
    for (const r of new Set(back.map((s) => s.restaurantId))) logActivity(r, actor, 'restore-sent', { n: back.filter((s) => s.restaurantId === r).length, week: back[0].week, lists: true });
    save();
    return send(res, 200, { restored: back.length });
  }
  let mm;
  if (m === 'DELETE' && (mm = p.match(/^\/api\/admin\/submissions\/([a-f0-9]+)$/))) {
    const gone = db.submissions.find((s) => s.id === mm[1] && inScope(s.restaurantId));
    if (!gone) return fail(res, 404, 'Not found');
    db.submissions = db.submissions.filter((s) => s !== gone);
    logActivity(gone.restaurantId, actor, 'delete-sent', { n: gone.items.length, week: gone.week, sentBy: gone.employee });
    save();
    return send(res, 200, { ok: true });
  }
  // Activity log: who did what, newest first.
  if (m === 'GET' && p === '/api/admin/activity') {
    if (!needView()) return;
    const rids = restaurantsIn(view);
    // Paged (50 at a time), searched here so search covers the whole history.
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase(), who = url.searchParams.get('who') || '';
    const mine = db.activity.filter((e) => rids.includes(e.rid));
    const { page, more } = pageOf(mine.filter((e) => (!who || e.who === who) && activityMatches(e, q)), url, { def: 50 });
    // Everyone who appears in the log, for the "who" filter (sent with the first page only).
    const people = url.searchParams.get('before') ? undefined : [...new Set(mine.map((e) => e.who))].sort();
    return send(res, 200, { entries: page, more, people });
  }
  // Monthly report
  if (m === 'GET' && p === '/api/admin/report') {
    const months = reportMonths(scope);
    const month = url.searchParams.get('month') || months[0];
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return fail(res, 400, 'Invalid month');
    return send(res, 200, { months, ...monthReport(month, true, scope) });
  }
  // Order-day reminders
  if (p === '/api/admin/reminders') {
    const phones = () => Object.fromEntries(scope.map((r) => [r, db.pushSubs.filter((x) => x.rid === r).length]));
    if (m === 'GET') return send(res, 200, { reminders: mine(db.reminders), phones: phones(), orderDays: mine(db.orderDays) });
    if (m === 'PUT') {
      for (const [r, h] of Object.entries(body)) {
        if (!findRestaurant(r) || !inScope(r)) continue;
        if (h == null || h === '' || h === 0) { if (db.reminders[r]) logActivity(r, actor, 'settings', { what: 'reminders', value: null }); delete db.reminders[r]; continue; }
        const n = Number(h);
        if (!(n >= 1 && n <= 72)) return fail(res, 400, 'Choose 1 to 72 hours before');
        if (db.reminders[r] !== n) logActivity(r, actor, 'settings', { what: 'reminders', value: n });
        db.reminders[r] = n;
        delete db.reminded[r];
      }
      save();
      return send(res, 200, { reminders: mine(db.reminders), phones: phones() });
    }
  }
  if (m === 'POST' && p === '/api/admin/reminders/test') {
    const rid = findRestaurant(body.restaurant)?.id;
    if (!rid) return fail(res, 400, 'Pick one restaurant');
    if (!db.pushSubs.some((x) => x.rid === rid)) return fail(res, 400, `No phones have turned on reminders for ${restaurantName(rid)} yet`);
    // In the background: the page follows the job (GET /api/jobs/:id) to say how it went.
    return send(res, 202, { job: await jobs.enqueue('remind', { rid }, { businessId: rid, maxAttempts: 1 }) });
  }
  // Suppliers: who each item is bought from.
  if (p === '/api/admin/suppliers') {
    const out = ({ businessIds, ...x }) => ({ ...x, items: db.items.filter((i) => i.active && i.supplierId === x.id).length });
    const ours = db.suppliers.filter((x) => supplierIn(x, scope));
    if (m === 'GET') return send(res, 200, { suppliers: ours.map(out), suggestions: SUGGESTED_SUPPLIERS.filter((g) => !ours.some((x) => sameName(x.name, g.name))) });
    if (m === 'POST') {
      const name = cleanStr(body.name, 80);
      const website = cleanUrl(body.website);
      if (website === null) return fail(res, 400, 'That website address does not look right, e.g. www.example.com');
      if (!name) return fail(res, 400, 'Supplier name is required');
      if (ours.some((x) => sameName(x.name, name))) return fail(res, 409, 'That supplier is already on the list');
      const sup = { id: newId(), name, whatsapp: cleanPhone(body.whatsapp), note: cleanStr(body.note, 200), website, ...((owner || !coversAll) && { businessIds: [...scope] }) };
      db.suppliers.push(sup);
      for (const r of scope) logActivity(r, actor, 'supplier', { what: 'added', name });
      save();
      return send(res, 200, { supplier: out(sup) });
    }
  }
  const sm = p.match(/^\/api\/admin\/suppliers\/([a-f0-9]+)$/);
  if (sm) {
    const sup = db.suppliers.find((x) => x.id === sm[1] && supplierIn(x, scope));
    if (!sup) return fail(res, 404, 'Not found');
    if (m === 'PUT') {
      const was = JSON.stringify([sup.name, sup.whatsapp, sup.note, sup.website]), wasName = sup.name;
      if (body.name !== undefined) {
        const name = cleanStr(body.name, 80);
        if (!name) return fail(res, 400, 'Supplier name is required');
        if (db.suppliers.some((x) => x !== sup && supplierIn(x, scope) && sameName(x.name, name))) return fail(res, 409, 'That supplier is already on the list');
        sup.name = name;
      }
      if (body.whatsapp !== undefined) sup.whatsapp = cleanPhone(body.whatsapp);
      if (body.note !== undefined) sup.note = cleanStr(body.note, 200);
      if (body.website !== undefined) {
        const website = cleanUrl(body.website);
        if (website === null) return fail(res, 400, 'That website address does not look right, e.g. www.example.com');
        sup.website = website;
      }
      if (JSON.stringify([sup.name, sup.whatsapp, sup.note, sup.website]) !== was) for (const r of scope) logActivity(r, actor, 'supplier', { what: 'changed', name: sup.name, ...(wasName !== sup.name && { was: wasName }) });
      save();
      return send(res, 200, { supplier: (({ businessIds, ...x }) => x)(sup) });
    }
    if (m === 'DELETE') {
      db.suppliers = db.suppliers.filter((x) => x !== sup);
      for (const i of db.items) if (i.supplierId === sup.id) delete i.supplierId;
      for (const r of scope) logActivity(r, actor, 'supplier', { what: 'removed', name: sup.name });
      save();
      return send(res, 200, { ok: true });
    }
  }
  // Delivery check: what arrived. Missing and short amounts go on the next order's board.
  // Receipt photos for a week (taken with the phone's camera in the app, or picked from files).
  if (p === '/api/admin/receipts' || p.startsWith('/api/admin/receipts/')) {
    const pick = (r) => { const id = findRestaurant(r)?.id || (scope.length === 1 ? scope[0] : null); return id && inScope(id) ? id : null; };
    // The list carries a link to each small preview, not the preview itself, so the page can
    // load the pictures lazily (only those on screen) and the phone keeps them in its cache.
    const out = (x) => ({ id: x.id, rid: x.rid, week: x.week, by: x.by, at: x.at, thumbUrl: `/api/admin/receipts/${x.id}/thumb`, size: x.size });
    if (m === 'GET' && p === '/api/admin/receipts') {
      const rid = pick(url.searchParams.get('r')), week = url.searchParams.get('week');
      if (!rid) return fail(res, 400, 'Pick one restaurant');
      if (!isWeek(week) || weekStartOf(week) !== week) return fail(res, 400, 'Invalid week');
      return send(res, 200, { receipts: db.receipts.filter((x) => x.rid === rid && x.week === week).map(out) });
    }
    if (m === 'POST' && p === '/api/admin/receipts') {
      const rid = pick(body.restaurant), week = body.week;
      if (!rid) return fail(res, 400, 'Pick one restaurant');
      if (!isWeek(week) || weekStartOf(week) !== week) return fail(res, 400, 'Invalid week');
      const photo = isPhotoDataUrl(body.image);
      const thumb = String(body.thumb || '');
      if (!photo) return fail(res, 400, 'That is not a photo (JPEG, PNG or WebP)');
      const img = [null, photo.mime], data = photo.data;
      if (data.length > 1.5 * 1024 * 1024) return fail(res, 400, 'That photo is too large (up to 1.5 MB)');
      if (!isPhotoDataUrl(thumb, 40 * 1024)) return fail(res, 400, 'Invalid preview');
      if (db.receipts.filter((x) => x.rid === rid && x.week === week).length >= 20) return fail(res, 400, 'Up to 20 receipt photos a week');
      const r = { id: newId(), rid, week, by: actor, at: new Date().toISOString(), thumb, size: data.length };
      await receipts.put(r.id, rid, img[1], data);
      db.receipts.push(r);
      logActivity(rid, actor, 'receipt-added', { week });
      save();
      return send(res, 200, { receipt: out(r) });
    }
    const mm2 = /^\/api\/admin\/receipts\/([a-f0-9]+)(\/photo|\/thumb)?$/.exec(p);
    const r = mm2 && db.receipts.find((x) => x.id === mm2[1] && inScope(x.rid));
    if (!r) return fail(res, 404, 'That photo no longer exists');
    if (m === 'GET' && mm2[2] === '/thumb') {
      const t = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(r.thumb || '');
      if (!t) return fail(res, 404, 'No preview');
      const buf = Buffer.from(t[2], 'base64');
      // A photo never changes (a new one gets a new id), so the phone can keep it for a week.
      res.writeHead(200, { 'Content-Type': t[1], 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=604800, immutable', 'X-Content-Type-Options': 'nosniff' });
      return res.end(buf);
    }
    if (m === 'GET' && mm2[2] === '/photo') {
      const ph = await receipts.get(r.id);
      if (!ph) return fail(res, 404, 'That photo no longer exists');
      res.writeHead(200, { 'Content-Type': ph.mime, 'Content-Length': ph.data.length, 'Cache-Control': 'private, max-age=604800, immutable', 'X-Content-Type-Options': 'nosniff' });
      return res.end(ph.data);
    }
    if (m === 'DELETE' && !mm2[2]) {
      db.receipts = db.receipts.filter((x) => x !== r);
      await receipts.del(r.id);
      logActivity(r.rid, actor, 'receipt-removed', { week: r.week });
      save();
      return send(res, 200, { ok: true });
    }
    return fail(res, 404, 'Not found');
  }
  if (m === 'POST' && p === '/api/admin/delivery') {
    const rid = findRestaurant(body.restaurant)?.id;
    const { week, key, status } = body;
    if (!rid) return fail(res, 400, 'Pick one restaurant');
    if (!isWeek(week) || typeof key !== 'string' || key.length > 200) return fail(res, 400, 'Invalid request');
    if (![null, 'ok', 'short', 'missing'].includes(status ?? null)) return fail(res, 400, 'Invalid status');
    const row = weekSummary(rid, week, { lite: true }).rows.find((r) => r.key === key);
    if (!row) return fail(res, 404, 'That item is not on this week’s list');
    const ordered = row.byRestaurant[rid] || 0;
    let got = null;
    if (status === 'short') {
      got = Math.round(Number(body.got) * 100) / 100;
      if (!(got >= 0 && got < ordered)) return fail(res, 400, `Enter how many arrived (less than the ${ordered} ordered)`);
    }
    const shortBy = status === 'missing' ? ordered : status === 'short' ? money(ordered - got) : 0;
    const dk = `${rid}:${week}`;
    const d = (db.deliveries[dk] ||= {});
    const prev = d[key];
    const now = new Date().toISOString();
    // Take back what an earlier mark put on a board, unless that board was sent since.
    if (prev?.carried && prev.carriedTo) {
      const b = getBoard(rid, prev.carriedTo);
      if (b && !(b.sentAt && b.sentAt > prev.at)) adjustBoard(rid, prev.carriedTo, row, -prev.carried);
    }
    let carriedTo = null;
    if (shortBy > 0) {
      carriedTo = orderWeekFor(rid) || nextWeekStart();
      adjustBoard(rid, carriedTo, row, shortBy, status === 'missing' ? 'Missing from the last delivery' : `Short in the last delivery (${got} of ${ordered} came)`);
    }
    if (status) d[key] = { status, got, ordered, carried: shortBy, carriedTo, at: now };
    else delete d[key];
    logActivity(rid, actor, 'delivery', { item: row.name, status: status || null, got, ordered, week });
    if (!Object.keys(d).length) delete db.deliveries[dk];
    save();
    return send(res, 200, { delivery: db.deliveries[dk] || {}, carried: shortBy, carriedTo });
  }
  const itemIn = (i) => i.restaurants.some(inScope);
  // The archived version 1.0 list belongs to the owner named by V1_BUSINESS_ID (or the version 1.0 setup).
  const v1Owner = coversAll || (!!V1_BUSINESS_ID && owners.businesses().some((b) => inScope(b.id) && owners.normCode(b.code) === owners.normCode(V1_BUSINESS_ID)));
  if (m === 'GET' && p === '/api/admin/items') return send(res, 200, { items: db.items.filter((i) => i.active && itemIn(i)), archived: { [V1_ARCHIVE]: v1Owner ? db.items.filter((i) => i.archived === V1_ARCHIVE).length : 0 } });
  // Bring back the archived version 1.0 item list (items with the same name already in use are skipped).
  if (m === 'POST' && p === '/api/admin/items/restore-archive') {
    if (!v1Owner) return fail(res, 404, 'Nothing to bring back');
    const tag = String(body.archive || V1_ARCHIVE);
    let restored = 0;
    for (const i of db.items) {
      if (i.archived !== tag) continue;
      if (!db.items.some((x) => x.active && x !== i && sameName(x.name, i.name))) {
        i.active = true; restored++;
        // CB and KCE are archived too: the item then goes to the place there is now.
        if (!i.restaurants.some((r) => findRestaurant(r) && inScope(r))) i.restaurants = [...scope];
      }
      delete i.archived;
    }
    if (restored) for (const r of scope) logActivity(r, actor, 'items-restored', { n: restored });
    save();
    return send(res, 200, { restored });
  }
  // Add inventory from a file: read it and guess the columns (nothing is saved yet).
  if (m === 'POST' && p === '/api/admin/items/import/preview') {
    const data = typeof body.data === 'string' ? body.data.replace(/^data:[^,]*,/, '') : '';
    if (!data) return fail(res, 400, 'Choose an Excel (.xlsx) or CSV file');
    const buf = Buffer.from(data, 'base64');
    if (buf.length > 5 * 1024 * 1024) return fail(res, 413, 'That file is too large (up to 5 MB)');
    let parsed;
    try { parsed = importer.parse(buf, cleanStr(body.filename, 200)); }
    catch (e) { return fail(res, e.status || 400, e.status ? e.message : 'This file could not be read. Upload an Excel (.xlsx) or CSV file.'); }
    if (!parsed.rows.length) return fail(res, 400, 'The file is empty');
    const { header, map } = importer.guessColumns(parsed.rows);
    const width = parsed.rows[0].length;
    const headers = header >= 0 ? parsed.rows[header].map((h, i) => h || `Column ${i + 1}`) : Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
    const rows = parsed.rows.slice(header + 1);
    return send(res, 200, { sheet: parsed.sheet, headers, hasHeader: header >= 0, map, rows: rows.slice(0, importer.MAX_ROWS), total: rows.length, truncated: rows.length > importer.MAX_ROWS });
  }
  // Add many items at once (from a file or typed in). Items already on the list are skipped, or updated when asked.
  if (m === 'POST' && p === '/api/admin/items/import') {
    const list = Array.isArray(body.items) ? body.items : [];
    if (!list.length) return fail(res, 400, 'No items to add');
    if (list.length > importer.MAX_ROWS) return fail(res, 400, `Up to ${importer.MAX_ROWS} items at a time`);
    const restaurants = [...scope].filter((r) => findRestaurant(r));
    if (!restaurants.length) return fail(res, 400, 'Register your business first');
    const ours = () => db.suppliers.filter((x) => supplierIn(x, scope));
    let added = 0, updated = 0, skipped = 0, suppliersAdded = 0;
    const seen = new Set(), problems = [];
    for (const [n, raw] of list.entries()) {
      if (!raw || typeof raw !== 'object') { skipped++; continue; }
      const name = cleanStr(raw.name, 80);
      if (!name) { skipped++; continue; }
      if (seen.has(name.toLowerCase())) { skipped++; continue; }
      seen.add(name.toLowerCase());
      const category = cleanStr(raw.category, 60);
      let price = cleanMoney(raw.price);
      if (price === undefined) { problems.push(`${name}: price "${String(raw.price).slice(0, 20)}" left blank`); price = null; }
      let supplierId;
      const supName = cleanStr(raw.supplier, 80);
      if (supName) {
        let sup = ours().find((x) => sameName(x.name, supName));
        if (!sup) {
          sup = { id: newId(), name: supName, whatsapp: '', note: '', website: '', ...((owner || !coversAll) && { businessIds: [...scope] }) };
          db.suppliers.push(sup); suppliersAdded++;
        }
        supplierId = sup.id;
      }
      const existing = db.items.find((i) => i.active && itemIn(i) && sameName(i.name, name));
      if (existing) {
        if (!body.update) { skipped++; continue; }
        if (category) existing.category = category;
        if (price != null) existing.price = price;
        if (supplierId) existing.supplierId = supplierId;
        updated++; continue;
      }
      if (db.items.filter((i) => i.active && itemIn(i)).length >= 10000) { problems.push(`Stopped at row ${n + 1}: up to 10,000 items`); break; }
      db.items.push({ id: newId(), name, category: category || 'Other', unit: '', restaurants: [...restaurants], active: true, ...(price != null && { price }), ...(supplierId && { supplierId }) });
      added++;
    }
    if (added || updated) for (const r of restaurants) logActivity(r, actor, 'items-imported', { added, updated, how: body.how === 'manual' ? 'manual' : 'file' });
    save();
    return send(res, 200, { added, updated, skipped, suppliersAdded, problems: problems.slice(0, 20) });
  }
  if (m === 'POST' && p === '/api/admin/items') {
    const name = cleanStr(body.name, 80), category = cleanStr(body.category, 60) || 'Other', unit = '';
    const restaurants = cleanRestaurants(body.restaurants) ?? [...scope];
    if (!name) return fail(res, 400, 'Item name is required');
    if (!restaurants.length) return fail(res, 400, 'Pick at least one restaurant');
    if (db.items.some((i) => sameName(i.name, name) && i.active && itemIn(i))) return fail(res, 409, 'That item already exists');
    const price = cleanMoney(body.price);
    if (price === undefined) return fail(res, 400, 'Enter a price, e.g. 12.50');
    const item = { id: newId(), name, category, unit, restaurants, active: true, ...(price != null && { price }) };
    db.items.push(item);
    for (const r of restaurants) logActivity(r, actor, 'item-added', { item: name });
    save();
    return send(res, 200, { ok: true, item });
  }
  if ((mm = p.match(/^\/api\/admin\/items\/([a-f0-9]+)$/))) {
    const item = db.items.find((i) => i.id === mm[1] && itemIn(i));
    if (!item) return fail(res, 404, 'Not found');
    if (m === 'PUT') {
      const was = { name: item.name, category: item.category, price: item.price ?? null, supplierId: item.supplierId || null, active: item.active };
      if (body.name !== undefined) item.name = cleanStr(body.name, 80) || item.name;
      if (body.category !== undefined) item.category = cleanStr(body.category, 60) || item.category;
      if (body.price !== undefined) {
        const price = cleanMoney(body.price);
        if (price === undefined) return fail(res, 400, 'Enter a price, e.g. 12.50');
        if (price == null) delete item.price; else item.price = price;
      }
      if (body.restaurants !== undefined) {
        const rs = cleanRestaurants(body.restaurants);
        if (!rs || !rs.length) return fail(res, 400, 'Pick at least one restaurant, or remove the item');
        item.restaurants = rs;
      }
      if (body.active !== undefined) item.active = !!body.active;
      if (body.supplierId !== undefined) {
        if (!body.supplierId) delete item.supplierId;
        else if (db.suppliers.some((x) => x.id === body.supplierId && supplierIn(x, scope))) item.supplierId = body.supplierId;
        else return fail(res, 400, 'Unknown supplier');
      }
      const supN = (id) => db.suppliers.find((x) => x.id === id)?.name || 'none';
      const changes = [was.name !== item.name && `was “${was.name}”`, was.category !== item.category && `category ${item.category}`,
        was.price !== (item.price ?? null) && `price ${item.price ?? 'none'}`, was.supplierId !== (item.supplierId || null) && `supplier ${supN(item.supplierId)}`,
        was.active !== item.active && (item.active ? 'brought back' : 'hidden')].filter(Boolean).join(', ');
      if (changes) for (const r of item.restaurants) if (inScope(r)) logActivity(r, actor, 'item-changed', { item: item.name, changes });
      save();
      return send(res, 200, { ok: true, item });
    }
    if (m === 'DELETE') {
      // Hide rather than erase, so old lists still show the item correctly.
      item.active = false;
      for (const r of item.restaurants) logActivity(r, actor, 'item-removed', { item: item.name });
      save();
      return send(res, 200, { ok: true });
    }
  }
  return fail(res, 404, 'Not found');
}

/**
 * Is this data URL really a JPEG, PNG or WebP picture? Checks the file's own first bytes, not only
 * the label it came with, so a script or web page renamed "selfie.jpg" is refused.
 */
function isPhotoDataUrl(url, maxLen) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(url || ''));
  if (!m || (maxLen && url.length > maxLen)) return null;
  const buf = Buffer.from(m[2], 'base64');
  const ok = m[1] === 'jpeg' ? buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
    : m[1] === 'png' ? buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP';
  return ok ? { mime: 'image/' + m[1], data: buf } : null;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '/login') rel = '/home.html'; // welcome page: sign in, register, pick a restaurant
  if (rel === '/admin') rel = '/admin.html';
  if (rel === '/platform') rel = '/platform.html';
  // The staff app: /board (whichever business you belong to) or a business's own address.
  if (/^\/board\/?$/.test(rel) || (/^\/[A-Za-z0-9-]+\/?$/.test(rel) && findRestaurant(rel.replace(/\//g, '')))) rel = '/index.html';
  const go = (to) => { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' }); res.end(); };
  if (rel === '/index.html' && url.pathname.replace(/\//g, '') === 'index.html') return go('/');
  // Old links to an archived restaurant (e.g. /cb, /kce from version 1.0) open the board there is now.
  const slug = url.pathname.replace(/\//g, '').toLowerCase();
  if (rel !== '/index.html' && db.archivedRestaurants?.some((r) => r.id === slug)) return go('/board');
  // Staff sign in on the home page (account or Okta) before seeing the board.
  if (rel.endsWith('.html')) accounts.refresh(req, res); // opening a page counts as using the app
  if (rel === '/index.html' && !auth.getUser(req) && !accounts.getUser(req) && !owners.session(req)?.owner) {
    if (accounts.REQUIRED) return go('/?next=' + encodeURIComponent(url.pathname) + (accounts.timedOut(req) ? '&timeout=1' : ''));
    if (auth.staffNeedsLogin()) return go('/auth/login?returnTo=' + encodeURIComponent(url.pathname));
  }
  if (rel === '/admin.html' && auth.adminNeedsLogin() && !auth.getUser(req)) return go('/auth/login?returnTo=' + encodeURIComponent(url.pathname));
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return fail(res, 403, 'Forbidden');
  staticFile(file, (err, f) => {
    if (err) return send(res, 404, 'Not found');
    // Inside the Android app, page HTML is fetched by Capacitor itself so it can add its bridge
    // script; it must get the plain page every time (no compression, no "not changed").
    // Styles, scripts and data still come compressed and cached.
    const ua = String(req.headers['user-agent'] || '');
    if (f.type.startsWith('text/html') && (/SupplyListApp/.test(ua) || /; wv\)/.test(ua))) {
      res.writeHead(200, { 'Content-Type': f.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache', 'Content-Length': f.raw.length });
      return res.end(req.method === 'HEAD' ? undefined : f.raw);
    }
    const head = { 'Content-Type': f.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache', ETag: f.etag, Vary: 'Accept-Encoding, User-Agent' };
    // The phone already has this exact file: say so in a few bytes instead of sending it again.
    const known = String(req.headers['if-none-match'] || '').split(/\s*,\s*/);
    if (known.includes(f.etag) || known.includes('W/' + f.etag)) { res.writeHead(304, head); return res.end(); }
    const enc = encodingFor(req);
    const body = (enc && f[enc]) || f.raw;
    if (body !== f.raw) head['Content-Encoding'] = enc;
    head['Content-Length'] = body.length;
    res.writeHead(200, head);
    res.end(req.method === 'HEAD' ? undefined : body);
  });
}

/**
 * Page files (HTML, CSS, JS) kept in memory, already compressed, with a fingerprint (ETag).
 * Read and compressed once per change of the file, not on every visit.
 */
const staticCache = new Map();
function staticFile(file, cb) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return cb(err || new Error('not a file'));
    const hit = staticCache.get(file);
    if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return cb(null, hit);
    fs.readFile(file, (err2, raw) => {
      if (err2) return cb(err2);
      const type = MIME[path.extname(file)] || 'application/octet-stream';
      const f = { raw, type, mtime: st.mtimeMs, size: st.size, etag: '"' + crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 20) + '"' };
      if (raw.length >= COMPRESS_MIN && /^(text\/|application\/(json|manifest)|image\/svg)/.test(type)) {
        f.br = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
        f.gzip = zlib.gzipSync(raw, { level: 9 });
      }
      staticCache.set(file, f);
      cb(null, f);
    });
  });
}

/**
 * Health check for Railway: a new version only gets traffic once this answers 200, so a version
 * that can't start, load its data or reach its database never replaces the one that works.
 * Says nothing private: just ok/not ok and why.
 */
let started = false;
async function health(res) {
  const problems = [];
  if (!started) problems.push('starting');
  if (!db || !Array.isArray(db.businesses)) problems.push('data not loaded');
  if (store.enabled) {
    try { await store.query('SELECT 1'); } catch { problems.push('database unreachable'); }
  } else if (!storageWritable()) problems.push('cannot save data');
  return send(res, problems.length ? 503 : 200, { ok: !problems.length, ...(problems.length && { problems }) }, { 'Cache-Control': 'no-store', 'X-Copy': cluster.ID });
}
/**
 * A request that changes data is read in full before it waits for the write lock, so a slow
 * phone sending a photo never holds up everyone else's changes.
 */
const READ_AHEAD_MAX = 8 * 1024 * 1024;
function readAhead(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > READ_AHEAD_MAX) { reject(Object.assign(new Error('That file is too large (up to 5 MB)'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
/**
 * Hold a response back until the change it answers is written to the database. Then the page
 * hears "done" only once it really is, and the X-Data-Rev it gets names that change.
 * Returns release(send = true); release(false) just stops holding (the watchdog answers instead).
 */
function holdResponse(res) {
  const calls = [];
  let ended = false, released = false;
  res.writeHead = function (...a) { if (!ended) calls.push(['writeHead', a]); return this; };
  res.write = function (...a) { if (!ended) calls.push(['write', a]); return true; };
  res.end = function (...a) { if (!ended) { ended = true; calls.push(['end', a]); } return this; };
  const release = (play = true) => {
    if (released) return;
    released = true;
    delete res.writeHead; delete res.write; delete res.end; // the usual ones again
    delete res.held;
    if (!play) return;
    if (!res.headersSent && !res.writableEnded) try { res.setHeader('X-Data-Rev', String(store.rev())); } catch {}
    for (const [fn, a] of calls) res[fn](...a);
  };
  res.held = release;
  return release;
}
/** A request slower than this is written to the log. */
const SLOW_MS = Number(process.env.SLOW_REQUEST_MS) || 1000;
/** No request waits more than this for an answer (photo uploads get longer). */
const ANSWER_WITHIN_MS = Number(process.env.REQUEST_TIMEOUT_MS) || 30000;
function createServer() {
  started = true; // made only once the data is loaded (and the database is ready)
  jobs.start(); // (does nothing if already started)
  const server = http.createServer((req, res) => {
    // Every request gets an id (Railway's own when it sends one), returned as X-Request-Id and
    // written on every log line made while answering it, so one request can be followed.
    const id = String(req.headers['x-railway-request-id'] || req.headers['x-request-id'] || '').slice(0, 64).replace(/[^\w.-]/g, '') || crypto.randomBytes(8).toString('hex');
    res.setHeader('X-Request-Id', id);
    let pathname = '/';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch {}
    const route = pathname.startsWith('/api/') ? metrics.routeOf(pathname) : pathname;
    log.withContext({ request_id: id, ...tracing.ids(req), method: req.method, route }, () => handle(req, res, pathname));
  });
  async function handle(req, res, pathname) {
    const started = process.hrtime.bigint();
    res.once('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6, status = res.statusCode, ctx = log.context.getStore() || {};
      if (pathname.startsWith('/api/')) metrics.record(req.method, pathname, ms, status, ctx.business);
      // What gets a line: changes, errors, refusals and slow answers (not every board refresh).
      const fields = { status, ms: Math.round(ms) };
      if (status >= 500) log.error('Request failed', fields);
      else if (ms > SLOW_MS) log.warn('Slow request', fields);
      else if (status === 429) log.warn('Rate limited', fields);
      else if (pathname.startsWith('/api/') && req.method !== 'GET' && req.method !== 'HEAD') log[log.JSON_OUT ? 'info' : 'debug']('Request', fields); // on Railway; quiet on a laptop
    });
    const url = new URL(req.url, 'http://localhost');
    // Never hang: if nothing has been answered in time, say so (503, try again) instead of spinning.
    const limit = /\/receipts|\/import|\/backups/.test(url.pathname) ? ANSWER_WITHIN_MS * 3 : ANSWER_WITHIN_MS;
    const watchdog = setTimeout(() => {
      if (res.held) res.held(false); // waiting for the write lock too long: answer now
      if (res.headersSent) return;
      console.error(`Request took over ${limit / 1000} s: ${req.method} ${url.pathname}`);
      fail(res, 503, 'The server is taking too long. Please try again.');
    }, limit);
    res.once('close', () => clearTimeout(watchdog));
    try {
      if (url.pathname === '/healthz') return await health(res);
      // Too many requests from one address (a bot, a runaway script): ask it to slow down.
      const wait = ratelimit.take(ratelimit.kindOf(req.method, url.pathname), clientIp(req));
      if (wait) return send(res, 429, { error: `Too many requests. Please wait ${wait} second${wait === 1 ? '' : 's'} and try again.` }, { 'Retry-After': String(wait) });
      const reads = req.method === 'GET' || req.method === 'HEAD';
      if (url.pathname.startsWith('/api/') && (reads || url.pathname === '/api/client-error' || !store.enabled)) {
        // Reading. A page that has just made a change (maybe on another copy of the app) says
        // which (X-Min-Rev): fetch it first if this copy doesn't have it yet.
        if (store.enabled) {
          const min = Number(req.headers['x-min-rev']) || 0;
          if (min > store.rev()) await store.catchUp();
          res.setHeader('X-Data-Rev', String(store.rev()));
        }
        await api(req, res, url);
      } else if (url.pathname.startsWith('/api/')) {
        // A change: read it all, then make it with the write lock (one change at a time across
        // every copy, each made to up-to-date data), and answer once it is saved.
        req.rawBody = await readAhead(req);
        const release = holdResponse(res);
        try { await store.exclusive(() => api(req, res, url)); } finally { release(); }
      } else if (url.pathname.startsWith('/auth/') && req.method === 'GET') await store.exclusive(() => auth.handle(req, res, url));
      else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url);
      else fail(res, 405, 'Method not allowed');
    } catch (e) {
      // A crash in the app: the person sees a reference they can quote; the log has the details.
      if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : `Something went wrong on our side (reference ${res.getHeader('X-Request-Id')}). Please try again.`);
      if (!e.status) log.error(e);
    }
  }
  // Slow or stuck connections are cut off: headers within 20 s, the whole request within 2 min.
  // keepAlive is longer than Railway's proxy keeps idle connections, so it never sees a closed one.
  server.headersTimeout = 20000;
  server.requestTimeout = 120000;
  server.keepAliveTimeout = 65000;
  return server;
}

load();
backups.init({ dir: DATA_DIR, store });
receipts.init({ dir: DATA_DIR, store });
platform.init({ db: () => db, save: () => save(), isSecure: auth.APP_URL.startsWith('https://') });
accounts.init({ db: () => db, save: () => save(), isSecure: auth.APP_URL.startsWith('https://'), legacy: KEEP_V1_ITEMS });
owners.init({ db: () => db, save: () => save(), isSecure: auth.APP_URL.startsWith('https://'), idle: ADMIN_IDLE_MINUTES, max: accounts.MAX_DAYS });
/** Turn the admin/admin test account on for the right business, or off. */
const DEMO_ITEMS = [['Onions', 'Produce'], ['Tomatoes', 'Produce'], ['Potatoes', 'Produce'], ['Garlic', 'Produce'], ['Coriander', 'Produce'],
  ['Milk', 'Dairy'], ['Butter', 'Dairy'], ['Paneer', 'Dairy'], ['Basmati rice', 'Dry goods'], ['Flour', 'Dry goods'], ['Lentils', 'Dry goods'],
  ['Cumin', 'Spices'], ['Turmeric', 'Spices'], ['Chili powder', 'Spices'], ['Cooking oil', 'Oils'], ['Takeaway boxes', 'Packaging'], ['Napkins', 'Packaging']];
function seedDemo(rid) {
  for (const [name, category] of DEMO_ITEMS) db.items.push({ id: newId(), name, category, unit: '', restaurants: [rid], active: true });
}
/** Turn the admin/admin test account on for the right business, or off. TEST_ACCOUNT_BUSINESS_ID=demo: the Demo Kitchen business, for the staff app and the admin console. */
function syncTestAccount() {
  if (KEEP_V1_ITEMS || process.env.NO_TEST_ACCOUNT) return null;
  let biz = null;
  const demo = TEST_ACCOUNT_BUSINESS_ID.toLowerCase() === 'demo';
  const d = owners.setDemo(demo, { createPlace, seed: seedDemo });
  if (d === 'taken') console.log('  Demo: a real owner already signs in as "admin", so the demo admin console sign-in is off.');
  else if (d) { biz = d; console.log(`  Demo business: ${d.name} (${d.code}). admin/admin signs in to its staff app and admin console.`); }
  if (TEST_ACCOUNT_BUSINESS_ID && !demo) {
    biz = owners.findByCode(TEST_ACCOUNT_BUSINESS_ID);
    if (!biz) console.log(`  Test account: no business with the ID ${TEST_ACCOUNT_BUSINESS_ID}, so admin/admin is off.`);
  }
  const r = accounts.setTestAccount(biz ? biz.id : null);
  if (r === 'taken') console.log('  Test account: a real account already uses the username "admin", so the test account is off.');
  if (r === 'on' && biz && !demo) console.log(`  Test account admin/admin is on, in ${biz.name} (${biz.code}).`);
  return biz;
}
if (!store.enabled) syncTestAccount(); // with DATABASE_URL, once the database is read (usePostgres)

/** With DATABASE_URL: use the database. The first time, it gets everything from data.json. */
async function usePostgres() {
  const saved = await store.start(() => db);
  if (saved) {
    db = saved;
    migrate();
    syncTestAccount();
    console.log(`  Data: PostgreSQL database (${store.where()})`);
  } else {
    syncTestAccount();
    const n = db.businesses.length;
    console.log(`  Data: PostgreSQL database (${store.where()}), empty: copying ${fs.existsSync(DATA_FILE) ? DATA_FILE : 'the starting data'} into it (${n} business${n === 1 ? '' : 'es'}).`);
    store.queue();
  }
  await store.flush();
  if (!saved && fs.existsSync(DATA_FILE)) await backups.create(db, 'before-database').catch((e) => console.error('Backup failed:', e.message));
}
// ---------- background jobs (jobs.js) ----------
jobs.define('remind', ({ rid }) => remindRestaurant(rid), { exclusive: false, label: 'Reminder to phones' });
jobs.define('backup', async ({ reason }) => {
  if (store.enabled) await store.flush(); // this copy up to date and everything written
  const b = reason === 'daily' ? await backups.daily(db) : await backups.create(db, reason || 'manual');
  if (b) console.log(`  Backup made (${Math.round(b.size / 1024)} KB), kept in ${backups.where()}.`);
  return b ? { id: b.id, size: b.size, reason: b.reason, createdAt: b.createdAt || null } : { skipped: 'already made today' };
}, { exclusive: false, label: 'Backup' });

/** The daily backup: a job, once a day (the leader checks every hour). */
async function dailyBackup() {
  try { await jobs.enqueue('backup', { reason: 'daily' }, { dedupe: 'backup-daily:' + new Date().toISOString().slice(0, 10), maxAttempts: 3 }); }
  catch (e) { console.error('Daily backup failed:', e.message); }
}
/** Every minute, on one copy only: send boards on order day, remind staff, tidy the job queue. */
async function minuteWork() {
  if (!cluster.isLeader()) return;
  try {
    await store.exclusive(async () => {
      try { autoSendBoards(); } catch (e) { console.error(e); }
      await checkReminders().catch((e) => console.error(e));
    });
    await jobs.tidy();
  } catch (e) { console.error('Scheduled work failed:', e.message); }
}

/** Each copy says it's running (and shares its timings) every 30 seconds. */
const copyStarted = new Date();
async function shareCopy() {
  if (!store.enabled) return;
  const info = { leader: cluster.isLeader(), rev: store.rev(), memoryMB: Math.round(process.memoryUsage().rss / 1048576), version: VERSION, metrics: metrics.snapshot() };
  await store.query(`INSERT INTO app_copies (id, started_at, seen_at, info) VALUES ($1, $2, now(), $3::jsonb)
    ON CONFLICT (id) DO UPDATE SET seen_at = now(), info = EXCLUDED.info`, [cluster.ID, copyStarted, JSON.stringify(info)]).catch(() => {});
  await store.query(`DELETE FROM app_copies WHERE seen_at < now() - interval '1 day'`).catch(() => {});
}
/** The copies seen in the last 2 minutes. */
async function copies() {
  if (!store.enabled) return [{ id: cluster.ID, startedAt: copyStarted.toISOString(), seenAt: new Date().toISOString(), leader: true, rev: 0, memoryMB: Math.round(process.memoryUsage().rss / 1048576), version: VERSION }];
  await shareCopy();
  const rows = (await store.query(`SELECT id, started_at, seen_at, info FROM app_copies WHERE seen_at > now() - interval '2 minutes' ORDER BY started_at`)).rows;
  return rows.map((r) => ({ id: r.id, startedAt: r.started_at.toISOString(), seenAt: r.seen_at.toISOString(), leader: !!r.info.leader, rev: r.info.rev,
    memoryMB: r.info.memoryMB, version: r.info.version, metrics: r.info.metrics }));
}
/** Keys and secrets made on first use: made once, at start, with the write lock (never by two copies at once). */
function ensureSecrets() {
  vapid();
  accounts.ensureSecret();
  platform.ensureSecret();
}

if (require.main === module) (async () => {
  if (store.enabled) {
    try { await usePostgres(); await store.exclusive(ensureSecrets); }
    catch (e) { console.error(`Could not use the database (${store.where()}): ${e.message}`); process.exit(1); }
    // Write the last changes before Railway stops the app (it does on every update), let go of
    // the leader lock so another copy takes over at once, and finish the job in hand.
    for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, async () => {
      jobs.stop();
      for (let i = 0; i < 50 && !jobs.idle(); i++) await new Promise((r) => setTimeout(r, 200));
      await cluster.stop().catch(() => {});
      await store.close().finally(() => process.exit(0));
    });
  } else ensureSecrets();
  // One copy (the leader) does the scheduled work; whichever copy takes over does it at once.
  cluster.onLeader((on) => { if (on) { minuteWork(); dailyBackup(); } });
  await cluster.start();
  jobs.start();
  setInterval(minuteWork, 60 * 1000).unref();
  setInterval(() => { if (cluster.isLeader()) dailyBackup(); }, 3600e3).unref();
  setInterval(shareCopy, 30e3).unref();
  createServer().listen(PORT, () => {
    shareCopy();
    console.log(`Supply list running on http://localhost:${PORT}`);
    console.log(`  Staff page: http://localhost:${PORT}/`);
    console.log(`  Admin console: http://localhost:${PORT}/admin  (owners register their business there; no PIN)`);
    console.log(`  Businesses registered: ${db.businesses.length}`);
    if (process.env.ADMIN_PIN) console.log('  Note: ADMIN_PIN is no longer used. You can delete it.');
    if (auth.enabled) console.log(`  Okta sign-in ON (${auth.PROTECT === 'all' ? 'staff and owner pages' : 'owner page'}). Redirect URI: ${auth.REDIRECT_URI}`);
    if (!store.enabled) console.log(`  Data file: ${DATA_FILE}`);
    if (!storageWritable()) console.log(`  ERROR: cannot write ${DATA_FILE}. Nothing will be saved until this is fixed.`);
    if (STORAGE_NOT_PERMANENT) console.log('  WARNING: no Railway volume attached. Lists are lost whenever the app restarts. Attach a volume (mount path /data), or add a PostgreSQL database.');
    const n = platform.allowedCount();
    console.log(`  Platform page (/platform): ${n ? `${n} email${n === 1 ? '' : 's'} may have a platform sign-in` : 'off: set PLATFORM_ADMINS to your email'}`);
    if (store.enabled) console.log(`  This copy: ${cluster.ID}${cluster.isLeader() ? ' (runs the scheduled work)' : ''}. Other copies can run next to it.`);
    store.exclusive(() => platform.newSetupCode()).catch((e) => console.error(e));
  });
})();
module.exports = { createServer, nextWeekStart, autoSendBoards, localNow, orderWeekFor, checkReminders, minutesToOrder };
