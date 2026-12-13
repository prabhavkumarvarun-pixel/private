'use strict';
/**
 * Restaurant Supply List
 * Staff pick what the restaurant needs for next week; the owner gets one
 * combined shopping list. No external dependencies: Node's built-in http
 * server and a JSON file for storage.
 *
 * Settings (environment variables):
 *   PORT        port to listen on (default 3000)
 *   ADMIN_PIN   PIN for the owner page (default 1234; change it!)
 *   STAFF_CODE  optional code staff must enter to submit (blank = none)
 *   DATA_DIR    where data.json is kept (default ./data)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PIN = String(process.env.ADMIN_PIN || '1234');
const STAFF_CODE = String(process.env.STAFF_CODE || '');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 200 * 1024;

// ---------- storage ----------
const DEFAULT_ITEMS = [
  ['Produce', ['Onions', 'kg'], ['Tomatoes', 'kg'], ['Potatoes', 'kg'], ['Garlic', 'kg'], ['Ginger', 'kg'], ['Lettuce', 'heads'], ['Lemons', 'pcs'], ['Green chillies', 'kg'], ['Coriander', 'bunches'], ['Bell peppers', 'kg']],
  ['Meat & Seafood', ['Chicken', 'kg'], ['Lamb / Mutton', 'kg'], ['Beef', 'kg'], ['Fish', 'kg'], ['Prawns', 'kg']],
  ['Dairy & Eggs', ['Milk', 'litres'], ['Butter', 'kg'], ['Cheese', 'kg'], ['Cream', 'litres'], ['Yogurt', 'kg'], ['Eggs', 'trays'], ['Paneer', 'kg']],
  ['Dry Goods', ['Rice', 'kg'], ['Flour', 'kg'], ['Sugar', 'kg'], ['Salt', 'kg'], ['Pasta', 'kg'], ['Lentils', 'kg'], ['Bread', 'loaves']],
  ['Oils & Sauces', ['Cooking oil', 'litres'], ['Olive oil', 'litres'], ['Ketchup', 'bottles'], ['Mayonnaise', 'jars'], ['Soy sauce', 'bottles'], ['Vinegar', 'bottles']],
  ['Spices', ['Black pepper', 'kg'], ['Chilli powder', 'kg'], ['Turmeric', 'kg'], ['Cumin', 'kg'], ['Garam masala', 'kg']],
  ['Beverages', ['Soft drinks', 'cases'], ['Bottled water', 'cases'], ['Coffee', 'kg'], ['Tea', 'boxes'], ['Juice', 'litres']],
  ['Cleaning & Disposables', ['Dish soap', 'bottles'], ['Floor cleaner', 'bottles'], ['Garbage bags', 'rolls'], ['Paper towels', 'rolls'], ['Napkins', 'packs'], ['Gloves', 'boxes'], ['Takeaway boxes', 'packs'], ['Cling film', 'rolls']],
];

function newId() { return crypto.randomBytes(6).toString('hex'); }

function defaultData() {
  const items = [];
  for (const [category, ...list] of DEFAULT_ITEMS) {
    for (const [name, unit] of list) items.push({ id: newId(), name, category, unit, active: true });
  }
  return { items, submissions: [], purchased: {} };
}

let db;
function load() {
  try {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    db.items ||= []; db.submissions ||= []; db.purchased ||= {};
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    db = defaultData();
    save();
  }
}
function save() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE); // atomic replace, so a crash never leaves half a file
}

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
const cleanStr = (s, max = 100) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}
const fail = (res, status, error) => send(res, status, { error });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/** Turn what a staff member sent into clean lines, trusting the catalog for names and units. */
function normaliseLines(lines) {
  if (!Array.isArray(lines)) return [];
  const out = new Map();
  for (const raw of lines.slice(0, 300)) {
    const qty = Math.round(Number(raw?.qty) * 100) / 100;
    if (!(qty > 0) || qty > 100000) continue;
    const note = cleanStr(raw?.note, 200);
    if (raw?.itemId) {
      const item = db.items.find((i) => i.id === raw.itemId);
      if (!item) continue;
      out.set(item.id, { itemId: item.id, name: item.name, category: item.category, unit: item.unit, qty, note });
    } else {
      const name = cleanStr(raw?.name, 80);
      if (!name) continue;
      const key = 'custom:' + name.toLowerCase();
      out.set(key, { itemId: null, name, category: 'Other (added by staff)', unit: cleanStr(raw?.unit, 20) || 'units', qty, note });
    }
  }
  return [...out.values()];
}

const lineKey = (l) => l.itemId || 'custom:' + l.name.toLowerCase() + '|' + l.unit.toLowerCase();

function weekSummary(week) {
  const subs = db.submissions.filter((s) => s.week === week);
  const purchased = db.purchased[week] || {};
  const order = new Map(db.items.map((i, idx) => [i.id, idx]));
  const agg = new Map();
  for (const s of subs) {
    for (const l of s.items) {
      const key = lineKey(l);
      let row = agg.get(key);
      if (!row) {
        const cat = l.itemId ? db.items.find((i) => i.id === l.itemId) : null;
        row = { key, name: cat?.name || l.name, category: cat?.category || l.category, unit: cat?.unit || l.unit, total: 0, requests: [], purchased: !!purchased[key] };
        agg.set(key, row);
      }
      row.total = Math.round((row.total + l.qty) * 100) / 100;
      row.requests.push({ employee: s.employee, qty: l.qty, note: l.note });
    }
  }
  const rows = [...agg.values()].sort((a, b) => {
    const ia = order.has(a.key) ? order.get(a.key) : 1e9;
    const ib = order.has(b.key) ? order.get(b.key) : 1e9;
    return ia - ib || a.name.localeCompare(b.name);
  });
  return {
    week,
    rows,
    submissions: subs
      .map((s) => ({ id: s.id, employee: s.employee, note: s.note, submittedAt: s.submittedAt, updatedAt: s.updatedAt, items: s.items }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  };
}

// ---------- routes ----------
async function api(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  // Public (staff) endpoints
  if (m === 'GET' && p === '/api/config') {
    return send(res, 200, { nextWeek: nextWeekStart(), needsStaffCode: !!STAFF_CODE });
  }
  if (m === 'GET' && p === '/api/catalog') {
    return send(res, 200, { items: db.items.filter((i) => i.active).map(({ id, name, category, unit }) => ({ id, name, category, unit })) });
  }
  if (m === 'GET' && p === '/api/my-list') {
    const employee = cleanStr(url.searchParams.get('employee'), 60);
    const week = url.searchParams.get('week');
    if (STAFF_CODE && !safeEqual(url.searchParams.get('code') || '', STAFF_CODE)) return fail(res, 403, 'Wrong staff code');
    if (!employee || !isWeek(week)) return fail(res, 400, 'Name and week are required');
    const mine = db.submissions.filter((s) => sameName(s.employee, employee));
    const current = mine.find((s) => s.week === week) || null;
    const previous = mine.filter((s) => s.week < week).sort((a, b) => b.week.localeCompare(a.week))[0] || null;
    return send(res, 200, { current, previous });
  }
  if (m === 'POST' && p === '/api/submit') {
    const body = await readBody(req);
    if (STAFF_CODE && !safeEqual(body.code || '', STAFF_CODE)) return fail(res, 403, 'Wrong staff code');
    const employee = cleanStr(body.employee, 60);
    const week = body.week;
    if (!employee) return fail(res, 400, 'Please enter your name');
    if (!isWeek(week)) return fail(res, 400, 'Invalid week');
    const items = normaliseLines(body.items);
    const note = cleanStr(body.note, 500);
    if (!items.length && !note) return fail(res, 400, 'Pick at least one item');
    const now = new Date().toISOString();
    let sub = db.submissions.find((s) => s.week === week && sameName(s.employee, employee));
    if (sub) Object.assign(sub, { employee, items, note, updatedAt: now });
    else db.submissions.push((sub = { id: newId(), week, employee, items, note, submittedAt: now, updatedAt: now }));
    save();
    return send(res, 200, { ok: true, submission: sub });
  }

  // Owner endpoints
  if (p.startsWith('/api/admin/')) {
    if (!safeEqual(req.headers['x-admin-pin'] || '', ADMIN_PIN)) return fail(res, 401, 'Wrong PIN');

    if (m === 'GET' && p === '/api/admin/check') return send(res, 200, { ok: true, defaultPin: ADMIN_PIN === '1234' });
    if (m === 'GET' && p === '/api/admin/weeks') {
      const counts = {};
      for (const s of db.submissions) counts[s.week] = (counts[s.week] || 0) + 1;
      const next = nextWeekStart();
      counts[next] ||= 0;
      const weeks = Object.entries(counts).map(([week, submissions]) => ({ week, submissions })).sort((a, b) => b.week.localeCompare(a.week));
      return send(res, 200, { nextWeek: next, weeks });
    }
    if (m === 'GET' && p === '/api/admin/summary') {
      const week = url.searchParams.get('week');
      if (!isWeek(week)) return fail(res, 400, 'Invalid week');
      return send(res, 200, weekSummary(week));
    }
    if (m === 'POST' && p === '/api/admin/purchased') {
      const { week, key, value } = await readBody(req);
      if (!isWeek(week) || typeof key !== 'string' || key.length > 200) return fail(res, 400, 'Invalid request');
      db.purchased[week] ||= {};
      if (value) db.purchased[week][key] = true; else delete db.purchased[week][key];
      save();
      return send(res, 200, { ok: true });
    }
    let mm;
    if (m === 'DELETE' && (mm = p.match(/^\/api\/admin\/submissions\/([a-f0-9]+)$/))) {
      const before = db.submissions.length;
      db.submissions = db.submissions.filter((s) => s.id !== mm[1]);
      if (db.submissions.length === before) return fail(res, 404, 'Not found');
      save();
      return send(res, 200, { ok: true });
    }
    if (m === 'GET' && p === '/api/admin/items') return send(res, 200, { items: db.items });
    if (m === 'POST' && p === '/api/admin/items') {
      const b = await readBody(req);
      const name = cleanStr(b.name, 80), category = cleanStr(b.category, 60) || 'Other', unit = cleanStr(b.unit, 20) || 'units';
      if (!name) return fail(res, 400, 'Item name is required');
      if (db.items.some((i) => sameName(i.name, name) && i.active)) return fail(res, 409, 'That item already exists');
      const item = { id: newId(), name, category, unit, active: true };
      db.items.push(item);
      save();
      return send(res, 200, { ok: true, item });
    }
    if ((mm = p.match(/^\/api\/admin\/items\/([a-f0-9]+)$/))) {
      const item = db.items.find((i) => i.id === mm[1]);
      if (!item) return fail(res, 404, 'Not found');
      if (m === 'PUT') {
        const b = await readBody(req);
        if (b.name !== undefined) item.name = cleanStr(b.name, 80) || item.name;
        if (b.category !== undefined) item.category = cleanStr(b.category, 60) || item.category;
        if (b.unit !== undefined) item.unit = cleanStr(b.unit, 20) || item.unit;
        if (b.active !== undefined) item.active = !!b.active;
        save();
        return send(res, 200, { ok: true, item });
      }
      if (m === 'DELETE') {
        // Hide rather than erase, so old lists still show the item correctly.
        item.active = false;
        save();
        return send(res, 200, { ok: true });
      }
    }
  }
  return fail(res, 404, 'Not found');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  if (rel === '/admin') rel = '/admin.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return fail(res, 403, 'Forbidden');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(req, res, url);
      else fail(res, 405, 'Method not allowed');
    } catch (e) {
      if (!res.headersSent) fail(res, e.status || 500, e.status ? e.message : 'Server error');
      if (!e.status) console.error(e);
    }
  });
}

load();
if (require.main === module) {
  createServer().listen(PORT, () => {
    console.log(`Supply list running on http://localhost:${PORT}`);
    console.log(`  Staff page: http://localhost:${PORT}/`);
    console.log(`  Owner page: http://localhost:${PORT}/admin`);
    if (ADMIN_PIN === '1234') console.log('  WARNING: owner PIN is the default 1234. Set ADMIN_PIN to change it.');
  });
}
module.exports = { createServer, nextWeekStart };
