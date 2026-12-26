'use strict';
// Keeping the data in PostgreSQL (DATABASE_URL): moving data.json into it, surviving restarts,
// readable tables, backups and restore. Starts a throwaway PostgreSQL server; skipped when
// PostgreSQL isn't installed on this computer.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

function findBin(name) {
  const dirs = [...(process.env.PATH || '').split(':')];
  try { for (const v of fs.readdirSync('/usr/lib/postgresql').sort().reverse()) dirs.unshift(`/usr/lib/postgresql/${v}/bin`); } catch {}
  for (const d of dirs) { const f = path.join(d, name); if (fs.existsSync(f)) return f; }
  return null;
}
const initdb = findBin('initdb'), pgCtl = findBin('pg_ctl');
if (!initdb || !pgCtl) { console.log('PostgreSQL tests skipped (PostgreSQL is not installed here)'); process.exit(0); }
let pgModule;
try { pgModule = require('pg'); } catch { console.log('PostgreSQL tests skipped (run npm install first)'); process.exit(0); }

// PostgreSQL refuses to run as root: then run it as the postgres user.
const asRoot = process.getuid && process.getuid() === 0;
const run = (bin, args) => execFileSync(asRoot ? 'runuser' : bin, asRoot ? ['-u', 'postgres', '--', bin, ...args] : args, { stdio: 'pipe' });
const pgPort = 55000 + Math.floor(Math.random() * 2000);
const pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-pg-'));
if (asRoot) execFileSync('chown', ['-R', 'postgres', pgDir]);
const DATABASE_URL = `postgres://postgres@127.0.0.1:${pgPort}/postgres`;

let port = 5300 + Math.floor(Math.random() * 500);
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TEST_ACCOUNT|NO_TEST_ACCOUNT|KEEP_V1|ADMIN_PIN|REQUIRE_LOGIN|STAFF_CODE|OKTA_|V1_BUSINESS_ID|PORT|DATA_DIR|DATABASE_URL|PLATFORM_ADMINS)/.test(k)));
function start(env, dataDir) {
  const p = ++port;
  const child = spawn(process.execPath, ['server.js'], { cwd: __dirname, env: { ...CLEAN, PLATFORM_ADMINS: 'boss@example.com', ...env, PORT: String(p), DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + log)), 20000);
    const on = (d) => {
      log += d;
      if (log.includes('Platform page')) {
        clearTimeout(t);
        resolve({ base: `http://127.0.0.1:${p}`, log: () => log, child,
          stop: (sig = 'SIGTERM') => new Promise((r) => { if (child.exitCode !== null || child.signalCode) return r(); child.once('exit', r); child.kill(sig); }) });
      }
    };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.once('exit', (c) => { clearTimeout(t); reject(new Error(`server exited (${c}):\n${log}`)); });
  });
}
let ip = 0;
const call = async (base, p, { method = 'GET', body, cookie } = {}) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.2.0.${++ip % 250}`, ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
  const set = (r.headers.getSetCookie?.() || [])[0];
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, body: json, cookie: set && set.split(';')[0] };
};
const register = async (base, businessName, email) => {
  const r = await call(base, '/api/owner/register', { method: 'POST', body: { type: 'commercial', businessName, firstName: 'Maya', lastName: 'Rao', email, password: 'Tamarind#Curry2027' } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  return { cookie: r.cookie, ...r.body.business };
};
/** A platform sign-in, set up with the code the app writes in its log (as on Railway). */
async function platformSignIn(srv) {
  const code = [...srv.log().matchAll(/Platform setup code[^:]*: ([A-Z2-9]{4}-[A-Z2-9]{4})/g)].pop()?.[1];
  let r = await call(srv.base, '/api/platform/login', { method: 'POST', body: { email: 'boss@example.com', password: 'Platform#Keeper2027' } });
  if (r.status !== 200) r = await call(srv.base, '/api/platform/setup', { method: 'POST', body: { email: 'boss@example.com', password: 'Platform#Keeper2027', code } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  return r.cookie;
}
const login = (base, email) => call(base, '/api/owner/login', { method: 'POST', body: { email, password: 'Tamarind#Curry2027' } });

(async () => {
  run(initdb, ['-D', pgDir, '-A', 'trust', '-U', 'postgres', '--no-sync']);
  run(pgCtl, ['-D', pgDir, '-o', `-p ${pgPort} -k ${pgDir} -c listen_addresses=127.0.0.1 -c fsync=off`, '-l', path.join(pgDir, 'log'), '-w', 'start']);
  const sql = new pgModule.Client({ connectionString: DATABASE_URL });
  let s;
  try {
    await sql.connect();
    const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'supply-pgdata-'));

    // ---- before: the data is in data.json ----
    const volume = dir();
    s = await start({}, volume);
    const boss = await register(s.base, 'Boss Kitchen', 'boss@example.com');
    const cafe = await register(s.base, 'Corner Cafe', 'sam@example.com');
    assert.strictEqual((await call(s.base, '/api/account/register', { method: 'POST', body: { businessId: cafe.code, name: 'Ravi Kumar', username: 'ravi', password: 'curry-leaves-9' } })).status, 200);
    let r = await call(s.base, '/api/admin/items', { method: 'POST', cookie: cafe.cookie, body: { name: 'Basmati rice', category: 'Dry goods' } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    await s.stop();

    // ---- DATABASE_URL set: everything is copied in on the first start ----
    s = await start({ DATABASE_URL }, volume);
    assert.match(s.log(), /PostgreSQL database \(127\.0\.0\.1:\d+\/postgres\), empty: copying .*data\.json into it \(2 businesses\)/);
    assert.ok(!s.log().includes('postgres@'), 'the database address is logged without user or password');
    const biz = (await sql.query('SELECT code, name, type, owner_id, created_at FROM businesses ORDER BY name')).rows;
    assert.deepStrictEqual(biz.map((b) => [b.name, b.code, b.type]), [['Boss Kitchen', boss.code, 'commercial'], ['Corner Cafe', cafe.code, 'commercial']]);
    assert.ok(biz[0].created_at instanceof Date && biz[0].owner_id);
    const own = (await sql.query('SELECT email, first_name, last_name, business_id FROM owners ORDER BY email')).rows;
    assert.deepStrictEqual(own.map((o) => o.email), ['boss@example.com', 'sam@example.com']);
    const st = (await sql.query('SELECT username, name, business_id, business_code, test_account FROM staff')).rows;
    assert.deepStrictEqual(st.map((u) => [u.username, u.name, u.business_id, u.business_code]), [['ravi', 'Ravi Kumar', cafe.id, cafe.code]], 'staff are linked to the business ID');
    assert.deepStrictEqual((await sql.query('SELECT email, business_code FROM owners ORDER BY email')).rows.map((o) => [o.email, o.business_code]), [['boss@example.com', boss.code], ['sam@example.com', cafe.code]]);
    const keys = (await sql.query('SELECT key FROM app_data')).rows.map((x) => x.key);
    for (const k of ['items', 'submissions', 'restaurants']) assert.ok(keys.includes(k), k);
    assert.ok(!keys.includes('owners') && !keys.includes('users') && !keys.includes('businesses'), 'people live in their own tables');
    // The activity log has its own table: one row per change, with who, what, when and which business.
    assert.ok(!keys.includes('activity'), 'the log is not one big value');
    const acts = (await sql.query('SELECT business_id, business_code, at, who, type FROM activity ORDER BY at DESC')).rows;
    const actOf = (type) => acts.find((a) => a.type === type);
    assert.deepStrictEqual([actOf('staff-registered')?.who, actOf('staff-registered')?.business_code], ['Ravi Kumar', cafe.code]);
    assert.ok(actOf('item-added') && actOf('business-registered') && actOf('item-added').at instanceof Date, JSON.stringify(acts));
    // The daily backup is a background job: made a moment after the start.
    const reasons = async () => (await sql.query('SELECT reason FROM backups ORDER BY id')).rows.map((x) => x.reason);
    for (let i = 0; i < 100 && (await reasons()).length < 2; i++) await new Promise((res) => setTimeout(res, 100));
    assert.deepStrictEqual(await reasons(), ['before-database', 'daily']);
    assert.ok((await sql.query("SELECT 1 FROM jobs WHERE kind = 'backup' AND status = 'done'")).rows.length, 'done by the job queue');
    // Signing in still works, with the same passwords; the item came across.
    let b = await login(s.base, 'sam@example.com');
    assert.strictEqual(b.status, 200, JSON.stringify(b.body));
    r = await call(s.base, '/api/admin/items', { cookie: b.cookie });
    assert.ok(JSON.stringify(r.body).includes('Basmati rice'), 'items moved too');
    // Receipt photos go in their own table, not in app_data.
    const wk = (await call(s.base, `/api/config?r=${cafe.id}`, { cookie: b.cookie })).body.nextWeek;
    const pic = Buffer.alloc(3000, 9); pic[0] = 0xff; pic[1] = 0xd8; pic[2] = 0xff; // starts like a real JPEG
    r = await call(s.base, '/api/admin/receipts', { method: 'POST', cookie: b.cookie, body: { restaurant: cafe.id, week: wk, image: 'data:image/jpeg;base64,' + pic.toString('base64'), thumb: 'data:image/jpeg;base64,/9j/AAAA' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const pr = (await sql.query('SELECT business_id, mime, data FROM receipt_photos WHERE id = $1', [r.body.receipt.id])).rows[0];
    assert.deepStrictEqual([pr.business_id, pr.mime, Buffer.compare(pr.data, pic)], [cafe.id, 'image/jpeg', 0]);
    const back = await fetch(`${s.base}/api/admin/receipts/${r.body.receipt.id}/photo`, { headers: { cookie: b.cookie } });
    assert.strictEqual(Buffer.compare(Buffer.from(await back.arrayBuffer()), pic), 0, 'the photo comes back from the database');
    assert.strictEqual((await call(s.base, '/api/platform/overview', { cookie: (await login(s.base, 'boss@example.com')).cookie })).status, 401, 'an owner sign-in never opens it');
    r = await call(s.base, '/api/platform/overview', { cookie: await platformSignIn(s) });
    assert.deepStrictEqual([r.body.storage.mode, r.body.storage.ok, r.body.totals.businesses, r.body.totals.staff], ['PostgreSQL database', true, 2, 1]);

    // New sign-ups go into the database; a restart (Railway stops the app on every update) keeps them.
    const late = await register(s.base, 'Late Bistro', 'late@example.com');
    await s.stop('SIGTERM');
    const signIns = (await sql.query("SELECT who FROM activity WHERE type = 'signed-in'")).rows.map((x) => x.who);
    assert.ok(signIns.length >= 2, 'owner sign-ins are logged');
    assert.strictEqual((await sql.query("SELECT count(*)::int AS n FROM owners WHERE email = 'late@example.com'")).rows[0].n, 1, 'written before stopping');

    // ---- the database is now the only place: a fresh volume doesn't matter ----
    s = await start({ DATABASE_URL }, dir());
    assert.match(s.log(), /Data: PostgreSQL database \(127\.0\.0\.1/);
    assert.ok(!/copying/.test(s.log()), 'nothing copied the second time');
    assert.match(s.log(), /Businesses registered: 3/);
    assert.strictEqual((await login(s.base, 'late@example.com')).status, 200);
    assert.strictEqual((await call(s.base, '/api/account/login', { method: 'POST', body: { username: 'ravi', password: 'curry-leaves-9' } })).status, 200);
    // Unchanged rows aren't written again.
    const stamp = (await sql.query("SELECT updated_at FROM businesses WHERE name = 'Boss Kitchen'")).rows[0].updated_at;
    await new Promise((res) => setTimeout(res, 300)); // the sign-ins above are written
    const oldest = (await sql.query('SELECT id, updated_at FROM activity ORDER BY at LIMIT 1')).rows[0];
    const nActs = (await sql.query('SELECT count(*)::int AS n FROM activity')).rows[0].n;
    await call(s.base, '/api/owner/login', { method: 'POST', body: { email: 'late@example.com', password: 'Tamarind#Curry2027' } });
    await new Promise((res) => setTimeout(res, 300));
    assert.strictEqual((await sql.query("SELECT updated_at FROM businesses WHERE name = 'Boss Kitchen'")).rows[0].updated_at.getTime(), stamp.getTime());
    assert.strictEqual((await sql.query('SELECT count(*)::int AS n FROM activity')).rows[0].n, nActs + 1, 'a sign-in adds one row to the log');
    assert.strictEqual((await sql.query('SELECT updated_at FROM activity WHERE id = $1', [oldest.id])).rows[0].updated_at.getTime(), oldest.updated_at.getTime(), 'older log rows are not rewritten');

    // ---- backups in the database, and restore ----
    const bossC = await platformSignIn(s);
    assert.strictEqual((await sql.query("SELECT count(*)::int AS n FROM app_data WHERE key = 'platformAdmins'")).rows[0].n, 1, 'the platform sign-in is kept in the database');
    r = await call(s.base, '/api/platform/backups', { method: 'POST', body: {}, cookie: bossC });
    assert.strictEqual(r.status, 202, JSON.stringify(r.body)); // a job, done in the background
    let bj = r.body.job;
    for (let i = 0; i < 100 && bj.status !== 'done'; i++) { await new Promise((res) => setTimeout(res, 50)); bj = (await call(s.base, '/api/jobs/' + bj.id, { cookie: bossC })).body.job; }
    assert.strictEqual(bj.status, 'done', JSON.stringify(bj));
    const bk = bj.result;
    assert.match(bk.id, /^\d+$/);
    await register(s.base, 'After Backup Diner', 'after@example.com');
    r = await call(s.base, `/api/platform/backups/${bk.id}/restore`, { method: 'POST', body: { confirm: 'RESTORE' }, cookie: bossC });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual((await sql.query("SELECT count(*)::int AS n FROM owners WHERE email = 'after@example.com'")).rows[0].n, 0, 'restored in the database too');
    assert.strictEqual((await sql.query('SELECT count(*)::int AS n FROM businesses')).rows[0].n, 3);
    r = await fetch(`${s.base}/api/platform/backups/${bk.id}/download`, { headers: { cookie: bossC } });
    assert.strictEqual(r.status, 200);
    const data = JSON.parse(require('zlib').gunzipSync(Buffer.from(await r.arrayBuffer())).toString('utf8'));
    assert.strictEqual(data.businesses.length, 3);

    // Staff managed from the platform page: the change reaches the database.
    const raviId = (await sql.query("SELECT id FROM staff WHERE username = 'ravi'")).rows[0].id;
    r = await call(s.base, '/api/platform/staff/move', { method: 'POST', body: { id: raviId, businessCode: boss.code }, cookie: bossC });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call(s.base, '/api/platform/staff/suspend', { method: 'POST', body: { id: raviId, suspended: true }, cookie: bossC });
    assert.strictEqual(r.status, 200);
    await new Promise((res) => setTimeout(res, 300));
    const moved = (await sql.query('SELECT business_id, business_code, disabled FROM staff WHERE id = $1', [raviId])).rows[0];
    assert.deepStrictEqual([moved.business_code, moved.disabled], [boss.code, true]);

    // Rows saved before the business_code column existed get it filled in at the next start.
    await sql.query('UPDATE staff SET business_code = NULL');
    await s.stop();
    s = await start({ DATABASE_URL }, dir());
    await new Promise((res) => setTimeout(res, 300));
    assert.strictEqual((await sql.query('SELECT business_code FROM staff WHERE id = $1', [raviId])).rows[0].business_code, boss.code);
    await s.stop();

    // ---- a wrong database address stops the app, rather than running with nothing saved ----
    await assert.rejects(start({ DATABASE_URL: `postgres://postgres@127.0.0.1:${pgPort + 1}/postgres` }, dir()), /Could not use the database \(127\.0\.0\.1:\d+\/postgres\)/);

    // ---- saving many rows is a few batched statements, not one query per row ----
    await sql.query('CREATE DATABASE batchtest');
    process.env.DATABASE_URL = DATABASE_URL.replace(/\/postgres$/, '/batchtest');
    const store = require('./store');
    const rows = {
      activity: Array.from({ length: 1200 }, (_, i) => ({ id: 'a' + i, rid: 'r1', at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), who: 'Ravi', type: 'add' })),
      users: Array.from({ length: 60 }, (_, i) => ({ id: 'u' + i, username: 'user' + i, name: 'User ' + i, businessId: 'b1' })),
      boards: { r1: { items: { onion: 2 } } }, suppliers: [{ name: 'no id, so app_data' }],
    };
    await store.start(() => rows);
    await store.flush();
    const count = async (t) => (await store.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n;
    assert.strictEqual(await count('activity'), 1200); assert.strictEqual(await count('staff'), 60);
    assert.ok(store.lastWriteStatements() <= 5, `1,260 rows in ${store.lastWriteStatements()} statements (3 activity batches, 1 staff, 1 app_data)`);
    rows.activity.splice(0, 900); rows.users[5].name = 'Renamed';
    await store.flush();
    assert.strictEqual(store.lastWriteStatements(), 2, 'removing 900 rows and renaming one person: one delete and one upsert');
    assert.strictEqual(await count('activity'), 300);
    assert.strictEqual((await store.query("SELECT name FROM staff WHERE id = 'u5'")).rows[0].name, 'Renamed');
    await store.flush();
    assert.strictEqual(store.lastWriteStatements(), 0, 'nothing changed: nothing sent');

    // ---- SQL injection: hostile text is stored as text, and never runs ----
    const evil = ["x'); DROP TABLE staff; --", "' OR '1'='1", 'Robert"); DELETE FROM activity; --', '$1 $2 ::jsonb \\', 'a\u0000b'.replace('\u0000', '')];
    evil.forEach((e, i) => rows.users.push({ id: e + i, username: e, name: e, businessId: e }));
    rows[evil[0]] = { note: evil[1] }; // even an odd key only becomes a value in app_data
    await store.flush();
    assert.strictEqual(await count('staff'), 60 + evil.length, 'the staff table is still there, with every row');
    assert.strictEqual(await count('activity'), 300, 'nothing deleted');
    for (const [i, e] of evil.entries()) assert.strictEqual((await store.query('SELECT name FROM staff WHERE id = $1', [e + i])).rows[0].name, e, 'stored exactly as typed');
    assert.deepStrictEqual((await store.query('SELECT value FROM app_data WHERE key = $1', [evil[0]])).rows[0].value, { note: evil[1] });
    await store.close();

    console.log('All PostgreSQL tests passed');
  } finally {
    if (s) await s.stop();
    await sql.end().catch(() => {});
    try { run(pgCtl, ['-D', pgDir, '-m', 'immediate', 'stop']); } catch {}
  }
})().catch((e) => { console.error(e); process.exit(1); });
