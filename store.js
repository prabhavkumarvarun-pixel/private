'use strict';
/**
 * PostgreSQL storage, used when DATABASE_URL is set (Railway: add a PostgreSQL database and
 * reference its DATABASE_URL in this service's variables).
 *
 * The app keeps working on its data in memory, as it always has. Every change is written to the
 * database a moment later (only what changed). Businesses, owners and staff get their own tables
 * with readable columns, so they can be looked at in Railway's data viewer; everything else is
 * kept in app_data, one row per kind of data (items, lists, suppliers, ...). Each row's `record`
 * or `value` column holds the full data the app uses.
 */
const URL_ = String(process.env.DATABASE_URL || '').trim();
const enabled = !!URL_;

// The tables with their own rows, and the readable columns pulled out of each record.
const iso = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
const TABLES = {
  businesses: { table: 'businesses', cols: {
    code: (r) => r.code ?? null, name: (r) => r.name ?? null, type: (r) => r.type ?? null,
    owner_id: (r) => r.ownerId ?? null, closed: (r) => !!r.closed, created_at: (r) => iso(r.createdAt) } },
  owners: { table: 'owners', cols: {
    business_id: (r) => r.businessId ?? null, business_code: (r, x) => x.codeOf(r.businessId), email: (r) => r.email ?? null, first_name: (r) => r.firstName ?? null,
    last_name: (r) => r.lastName ?? null, disabled: (r) => !!r.disabled, created_at: (r) => iso(r.createdAt), last_login_at: (r) => iso(r.lastLoginAt) } },
  users: { table: 'staff', cols: {
    business_id: (r) => r.businessId ?? null, business_code: (r, x) => x.codeOf(r.businessId), username: (r) => r.username ?? null, name: (r) => r.name ?? null,
    disabled: (r) => !!r.disabled, test_account: (r) => !!r.test, created_at: (r) => iso(r.createdAt), last_login_at: (r) => iso(r.lastLoginAt) } },
  // The activity log: one row per change, newest first by time (no positions to rewrite, so a
  // new entry is a single insert).
  activity: { table: 'activity', byTime: true, bizOf: (r) => r.rid, cols: {
    business_id: (r) => r.rid ?? null, business_code: (r, x) => x.codeOf(r.rid), at: (r) => iso(r.at), who: (r) => r.who ?? null, type: (r) => r.type ?? null } },
};
const bizOf = (t, r) => (t.bizOf ? t.bizOf(r) : r.businessId);
const COLTYPE = { closed: 'boolean', disabled: 'boolean', test_account: 'boolean', created_at: 'timestamptz', last_login_at: 'timestamptz', at: 'timestamptz' };

const SCHEMA = [
  ...Object.values(TABLES).map(({ table, cols }) => `CREATE TABLE IF NOT EXISTS ${table} (
    id text PRIMARY KEY,
    ${Object.keys(cols).map((c) => `${c} ${COLTYPE[c] || 'text'}`).join(',\n    ')},
    pos integer NOT NULL DEFAULT 0,
    record jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now())`),
  // Added later: the business ID (ABCD-2345) next to each owner and staff account.
  'ALTER TABLE owners ADD COLUMN IF NOT EXISTS business_code text',
  'ALTER TABLE staff ADD COLUMN IF NOT EXISTS business_code text',
  'CREATE INDEX IF NOT EXISTS activity_at ON activity (at DESC)',
  'CREATE INDEX IF NOT EXISTS activity_business ON activity (business_id, at DESC)',
  `CREATE TABLE IF NOT EXISTS app_data (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS receipt_photos (id text PRIMARY KEY, business_id text, mime text NOT NULL, data bytea NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS backups (id serial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), reason text NOT NULL, size integer NOT NULL, data bytea NOT NULL)`,
];

let pool = null;
let getDb = null;
const cache = new Map(); // what the database holds now: 'k:<key>' / '<table>:<id>' -> JSON text
let timer = null, running = null, dirty = false;
const state = { ok: true, lastSavedAt: null, lastError: null };

// jsonb can't hold the NUL character: drop it (it never belongs in this app's text).
const json = (v) => JSON.stringify(v, (k, x) => (typeof x === 'string' && x.includes('\u0000') ? x.replace(/\u0000/g, '') : x));
/** An array that can live in its own table: every entry an object with its own id. */
const rowsFit = (arr) => Array.isArray(arr) && arr.every((r) => r && typeof r === 'object' && typeof r.id === 'string' && r.id) && new Set(arr.map((r) => r.id)).size === arr.length;

function ssl() {
  if (/[?&]sslmode=/i.test(URL_)) return undefined; // the address says how
  let host = '';
  try { host = new URL(URL_).hostname; } catch {}
  // Railway's private network and this machine need no TLS; its public proxy does.
  return /\.railway\.internal$|^localhost$|^127\.|^::1$|^$/.test(host) ? false : { rejectUnauthorized: false };
}

async function connect() {
  const { Pool } = require('pg');
  // Time limits: connecting 15 s; a single statement 20 s (the database stops it); the app stops waiting at 25 s.
  pool = new Pool({ connectionString: URL_, ssl: ssl(), max: 4, connectionTimeoutMillis: 15000, statement_timeout: 20000, query_timeout: 25000, idle_in_transaction_session_timeout: 30000 });
  pool.on('error', (e) => console.error('Database connection error:', e.message));
  for (const sql of SCHEMA) await pool.query(sql);
}

/** The saved data, or null when the database is still empty. */
async function read() {
  const db = {};
  let any = false;
  for (const { key, value } of (await pool.query('SELECT key, value FROM app_data')).rows) {
    db[key] = value; any = true;
    cache.set('k:' + key, json(value));
  }
  for (const [key, { table, byTime }] of Object.entries(TABLES)) {
    const coded = 'business_code' in TABLES[key].cols;
    const rows = (await pool.query(`SELECT id, pos, record${coded ? ', business_code' : ''} FROM ${table} ORDER BY ${byTime ? 'at DESC NULLS LAST, id' : 'pos, id'}`)).rows;
    if (rows.length) any = true;
    for (const r of rows) cache.set(`${table}:${r.id}`, json([byTime ? 0 : r.pos, r.record, coded ? r.business_code : undefined]));
    if (!(key in db)) db[key] = rows.map((r) => r.record);
  }
  return any ? db : null;
}

/** Rows per statement when writing many at once (well under PostgreSQL's 65,535 parameters). */
const BATCH = 500;
/** How many statements the last write sent (tests check that this stays small). */
let lastStatements = 0;

/**
 * Write what changed since the last time, in one transaction.
 * Batched: all changed rows of a table go in one INSERT ... ON CONFLICT (500 rows a statement),
 * and all removed rows of a table in one statement with = ANY. So saving 300 changed rows is a
 * handful of statements, not 300 separate round trips to the database.
 */
async function write(db) {
  const seen = new Set();
  const changed = []; // { id, text } to put in the cache after the commit (text null: removed)
  const upserts = new Map(); // table -> { t, rows }
  const appData = []; // { id, text, key }
  const codes = new Map((Array.isArray(db.businesses) ? db.businesses : []).map((b) => [b && b.id, b && b.code]));
  const x = { codeOf: (id) => (id && codes.get(id)) || null };
  for (const [key, value] of Object.entries(db)) {
    if (value === undefined) continue;
    const t = TABLES[key];
    if (t && rowsFit(value)) {
      const byId = new Map(); // one row per id (a repeated id would make the batch fail)
      value.forEach((r, pos) => {
        if (t.byTime) pos = 0;
        const id = `${t.table}:${r.id}`, text = json([pos, r, 'business_code' in t.cols ? x.codeOf(bizOf(t, r)) : undefined]);
        seen.add(id);
        if (cache.get(id) === text) return;
        byId.set(id, { id, text, params: [r.id, ...Object.keys(t.cols).map((c) => t.cols[c](r, x)), pos, json(r)] });
      });
      if (byId.size) upserts.set(t.table, { t, rows: [...byId.values()] });
      continue;
    }
    // Everything else (and an unusual list of people) is one row of app_data.
    const id = 'k:' + key, text = json(value);
    seen.add(id);
    if (cache.get(id) === text) continue;
    appData.push({ id, text, key });
  }
  const gone = new Map(); // table (or app_data) -> rows no longer there
  for (const id of cache.keys()) {
    if (seen.has(id)) continue;
    const [kind, ...rest] = id.split(':');
    const table = kind === 'k' ? 'app_data' : kind;
    if (!gone.has(table)) gone.set(table, []);
    gone.get(table).push({ id, key: rest.join(':') });
  }

  // SQL injection: every value goes to the database as a parameter ($1, $2, …), never inside the
  // SQL text. Only table and column names are written into the text, and they come from TABLES
  // in this file; this check makes sure nothing else ever can be.
  const SAFE = new Set(['app_data', ...Object.values(TABLES).map((x) => x.table)]);
  for (const table of [...upserts.keys(), ...gone.keys()]) if (!SAFE.has(table)) throw new Error('Refusing to write to an unknown table');
  const statements = [];
  for (const [table, { t, rows }] of upserts) {
    const cols = Object.keys(t.cols);
    const per = cols.length + 3;
    for (let i = 0; i < rows.length; i += BATCH) {
      const chunk = rows.slice(i, i + BATCH);
      const values = chunk.map((_, j) => {
        const b = j * per;
        return `($${b + 1}, ${cols.map((c, k) => `$${b + k + 2}::${COLTYPE[c] || 'text'}`).join(', ')}, $${b + cols.length + 2}::int, $${b + cols.length + 3}::jsonb, now())`;
      });
      statements.push({ sql: `INSERT INTO ${table} (id, ${cols.join(', ')}, pos, record, updated_at) VALUES ${values.join(', ')}
        ON CONFLICT (id) DO UPDATE SET ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, pos = EXCLUDED.pos, record = EXCLUDED.record, updated_at = now()`,
      params: chunk.flatMap((r) => r.params) });
      changed.push(...chunk);
    }
  }
  if (appData.length) {
    statements.push({ sql: `INSERT INTO app_data (key, value, updated_at) VALUES ${appData.map((_, j) => `($${j * 2 + 1}, $${j * 2 + 2}::jsonb, now())`).join(', ')}
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, params: appData.flatMap((a) => [a.key, a.text]) });
    changed.push(...appData);
  }
  for (const [table, list] of gone) {
    for (let i = 0; i < list.length; i += BATCH * 10) {
      const chunk = list.slice(i, i + BATCH * 10);
      const where = table === 'app_data' ? 'key' : 'id';
      statements.push({ sql: `DELETE FROM ${table} WHERE ${where} = ANY($1::text[])`, params: [chunk.map((g) => g.key)] });
      changed.push(...chunk.map((g) => ({ id: g.id, text: null })));
    }
  }
  lastStatements = statements.length;
  if (!statements.length) return 0;
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    for (const st of statements) await c.query(st.sql, st.params);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
  for (const o of changed) (o.text === null ? cache.delete(o.id) : cache.set(o.id, o.text));
  return changed.length;
}

/** Write soon (several changes in a row become one write). Before connecting, only remembers. */
function queue() {
  dirty = true;
  if (!pool || timer || running) return;
  timer = setTimeout(() => { timer = null; flush().catch(() => {}); }, 40);
}
/** Write everything now; resolves once the database has it. */
async function flush() {
  if (!pool) return;
  if (timer) { clearTimeout(timer); timer = null; }
  if (running) { await running.catch(() => {}); if (!dirty) return; }
  dirty = false;
  running = (async () => {
    try {
      await write(getDb());
      state.ok = true; state.lastError = null; state.lastSavedAt = new Date().toISOString();
    } catch (e) {
      dirty = true;
      if (state.ok || state.lastError !== e.message) console.error('Could not save to the database:', e.message);
      state.ok = false; state.lastError = e.message;
      setTimeout(() => (dirty ? queue() : null), 5000).unref(); // try again shortly
      throw e;
    }
  })();
  try { await running; } finally { running = null; }
  if (dirty) queue();
}

/** Connect, and return the saved data (null when the database is empty). */
async function start(db) {
  getDb = db;
  await connect();
  return read();
}
const status = () => ({ mode: 'postgres', ok: state.ok, lastSavedAt: state.lastSavedAt, pending: dirty || !!running });
/** Where the database is, without the password: for the logs. */
function where() {
  try { const u = new URL(URL_); return `${u.hostname}${u.port ? ':' + u.port : ''}${u.pathname}`; } catch { return 'DATABASE_URL'; }
}
const query = (sql, params) => pool.query(sql, params);
async function close() { if (pool) { await flush().catch(() => {}); await pool.end().catch(() => {}); pool = null; } }

module.exports = { enabled, start, queue, flush, status, where, query, close, lastWriteStatements: () => lastStatements };
