'use strict';
/**
 * Backups of all the app's data: one a day automatically (the last 14 kept), and on request.
 * Each backup is the whole data, gzipped. They are kept in the database when the app uses one
 * (table "backups"), otherwise next to data.json in a "backups" folder.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const KEEP = { daily: 14, manual: 10, 'before-restore': 5, 'before-database': 3 };
const DAY_MS = 24 * 3600e3;
const REASONS = Object.keys(KEEP);

let opt = null; // { dir, store (or null) }
function init({ dir, store }) { opt = { dir: path.join(dir, 'backups'), store: store && store.enabled ? store : null }; }
const pack = (db) => zlib.gzipSync(Buffer.from(JSON.stringify(db)));
const unpack = (buf) => JSON.parse(zlib.gunzipSync(buf).toString('utf8'));

// ---- in files: backup-2026-12-18T09-30-00-000Z-daily.json.gz ----
const FILE_RE = /^backup-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)-([a-z-]+)\.json\.gz$/;
const fileTime = (s) => s.replace(/^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, '$1T$2:$3:$4.$5Z');
function fileList() {
  let names = [];
  try { names = fs.readdirSync(opt.dir); } catch { return []; }
  return names.map((n) => {
    const m = FILE_RE.exec(n);
    if (!m) return null;
    let size = 0; try { size = fs.statSync(path.join(opt.dir, n)).size; } catch {}
    return { id: n, createdAt: fileTime(m[1]), reason: m[2], size };
  }).filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

/** All backups, newest first: [{ id, createdAt, reason, size }]. */
async function list() {
  if (!opt.store) return fileList();
  const { rows } = await opt.store.query('SELECT id, created_at, reason, size FROM backups ORDER BY created_at DESC, id DESC');
  return rows.map((r) => ({ id: String(r.id), createdAt: new Date(r.created_at).toISOString(), reason: r.reason, size: r.size }));
}

async function create(db, reason = 'manual') {
  if (!REASONS.includes(reason)) throw new Error('Unknown backup reason');
  const data = pack(db);
  let made;
  if (opt.store) {
    const { rows } = await opt.store.query('INSERT INTO backups (reason, size, data) VALUES ($1, $2, $3) RETURNING id, created_at', [reason, data.length, data]);
    made = { id: String(rows[0].id), createdAt: new Date(rows[0].created_at).toISOString(), reason, size: data.length };
  } else {
    fs.mkdirSync(opt.dir, { recursive: true });
    const at = new Date().toISOString();
    const id = `backup-${at.replace(/[:.]/g, '-')}-${reason}.json.gz`;
    fs.writeFileSync(path.join(opt.dir, id), data);
    made = { id, createdAt: at, reason, size: data.length };
  }
  await prune();
  return made;
}

/** Keep only the newest few of each kind. */
async function prune() {
  const all = await list();
  const old = REASONS.flatMap((r) => all.filter((b) => b.reason === r).slice(KEEP[r]));
  for (const b of old) {
    if (opt.store) await opt.store.query('DELETE FROM backups WHERE id = $1', [Number(b.id)]);
    else fs.rmSync(path.join(opt.dir, b.id), { force: true });
  }
}

/** The gzipped backup, or null. */
async function file(id) {
  id = String(id || '');
  if (opt.store) {
    if (!/^\d{1,12}$/.test(id)) return null;
    const { rows } = await opt.store.query('SELECT data FROM backups WHERE id = $1', [Number(id)]);
    return rows[0] ? rows[0].data : null;
  }
  if (!FILE_RE.test(id)) return null; // a plain name only: never a path
  try { return fs.readFileSync(path.join(opt.dir, id)); } catch { return null; }
}
async function read(id) { const buf = await file(id); return buf ? unpack(buf) : null; }

/** Make today's backup when the last daily one is a day old (checked every hour). */
async function daily(db) {
  const last = (await list()).find((b) => b.reason === 'daily');
  if (last && Date.now() - Date.parse(last.createdAt) < DAY_MS - 10 * 60e3) return null;
  return create(db, 'daily');
}

module.exports = { init, list, create, file, read, daily, KEEP, where: () => (opt.store ? 'the database (table "backups")' : opt.dir) };
