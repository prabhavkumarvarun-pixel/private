'use strict';
// The platform page (its own sign-in, for emails in PLATFORM_ADMINS) and backups, with the data in data.json.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-platform-'));
process.env.DATA_DIR = DATA_DIR;
process.env.PLATFORM_ADMINS = ' Boss@Example.com, other-admin@example.com ';
for (const k of ['REQUIRE_LOGIN', 'STAFF_CODE', 'KEEP_V1', 'ADMIN_PIN', 'V1_BUSINESS_ID', 'TEST_ACCOUNT_BUSINESS_ID', 'DATABASE_URL']) delete process.env[k];
const { createServer } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let ip = 0;
  const call = async (p, { method = 'GET', body, cookie } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.1.0.${++ip % 250}`, ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = (r.headers.getSetCookie?.() || [])[0];
    const buf = Buffer.from(await r.arrayBuffer());
    let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch {}
    return { status: r.status, body: json, buf, headers: r.headers, cookie: set && set.split(';')[0] };
  };
  const register = async (businessName, email) => {
    const r = await call('/api/owner/register', { method: 'POST', body: { type: 'commercial', businessName, firstName: 'Maya', lastName: 'Rao', email, password: 'Tamarind#Curry2027' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return { cookie: r.cookie, ...r.body.business };
  };
  try {
    const boss = await register('Boss Kitchen', 'boss@example.com');
    const shop = await register('Corner Cafe', 'sam@example.com');
    const staff = await call('/api/account/register', { method: 'POST', body: { businessId: shop.code, name: 'Ravi Kumar', username: 'ravi', password: 'curry-leaves-9' } });
    assert.strictEqual(staff.status, 200, JSON.stringify(staff.body));

    // ---- who may open it: only a platform sign-in, never a restaurant owner's ----
    const platform = require('./platform');
    let r;
    for (const c of [undefined, shop.cookie, boss.cookie, staff.cookie]) {
      assert.strictEqual((await call('/api/platform/overview', { cookie: c })).status, 401, 'owners (even one listed in PLATFORM_ADMINS) and staff may not');
      assert.strictEqual((await call('/api/platform/backups', { method: 'POST', body: {}, cookie: c })).status, 401);
    }
    assert.strictEqual((await call('/api/admin/check', { cookie: boss.cookie })).body.platformAdmin, undefined, 'the admin console knows nothing of it');
    let s0 = (await call('/api/platform/session')).body;
    assert.deepStrictEqual([s0.admin, s0.enabled, s0.hasAccount], [null, true, false]);
    const page = await fetch(base + '/platform');
    assert.strictEqual(page.status, 200); assert.match(await page.text(), /Platform sign-in/);
    // Setting up: the code from the deploy log, an email in PLATFORM_ADMINS, a strong password.
    const code = platform.newSetupCode();
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const setup = (body) => call('/api/platform/setup', { method: 'POST', body: { email: 'boss@example.com', password: 'Platform#Keeper2027', code, ...body } });
    assert.strictEqual((await setup({ code: 'AAAA-BBBB' })).status, 403, 'wrong code');
    assert.match((await setup({ email: 'sam@example.com' })).body.error, /not in PLATFORM_ADMINS/);
    assert.strictEqual((await setup({ password: 'short' })).status, 400, 'strict password rules');
    assert.match((await setup({ password: 'Platform#Keeper2027', confirm: 'other' })).body.error, /different/);
    r = await setup({ name: 'The Boss', code: code.toLowerCase().replace('-', ' ') });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.created, r.body.admin.email, r.body.admin.name], [true, 'boss@example.com', 'The Boss']);
    assert.match(r.cookie, /^sl_platform=/);
    let pa = r.cookie;
    assert.strictEqual((await setup({})).status, 403, 'a code works once');
    assert.notStrictEqual(platform.currentSetupCode(), code, 'a new one is made');
    // Signing in; the owner password is not the platform password.
    const plogin = (email, password) => call('/api/platform/login', { method: 'POST', body: { email, password } });
    assert.strictEqual((await plogin('boss@example.com', 'Tamarind#Curry2027')).status, 401);
    assert.strictEqual((await plogin('sam@example.com', 'Tamarind#Curry2027')).status, 401);
    r = await plogin('Boss@Example.com', 'Platform#Keeper2027');
    assert.strictEqual(r.status, 200); pa = r.cookie;
    s0 = (await call('/api/platform/session', { cookie: pa })).body;
    assert.deepStrictEqual([s0.admin.email, s0.hasAccount], ['boss@example.com', true]);
    // Sign-ins don't mix: the platform cookie doesn't open the admin console.
    assert.strictEqual((await call('/api/admin/check', { cookie: pa })).status, 401);
    // Forgot the password: a new code sets a new one, and signs out the old sessions.
    r = await setup({ password: 'Another#Keeper2028', code: platform.currentSetupCode() });
    assert.deepStrictEqual([r.status, r.body.created], [200, false]);
    assert.strictEqual((await call('/api/platform/overview', { cookie: pa })).status, 401, 'old session ended');
    pa = r.cookie;
    assert.strictEqual((await plogin('boss@example.com', 'Platform#Keeper2027')).status, 401);
    // Sign out.
    const out = await call('/api/platform/logout', { method: 'POST', body: {}, cookie: pa });
    assert.match(out.cookie, /^sl_platform=$/);
    pa = (await plogin('boss@example.com', 'Another#Keeper2028')).cookie;

    // ---- every business and staff account ----
    r = await call('/api/platform/overview', { cookie: pa });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const o = r.body;
    assert.deepStrictEqual(o.totals, { businesses: 2, owners: 2, staff: 1, newThisWeek: 2 });
    const cafe = o.businesses.find((b) => b.code === shop.code);
    assert.deepStrictEqual([cafe.name, cafe.owner.email, cafe.owner.name, cafe.staff], ['Corner Cafe', 'sam@example.com', 'Maya Rao', 1]);
    assert.ok(cafe.createdAt && typeof cafe.items === 'number' && typeof cafe.lists === 'number');
    assert.deepStrictEqual(o.staff.map((u) => [u.username, u.name, u.business.code]), [['ravi', 'Ravi Kumar', shop.code]]);
    assert.deepStrictEqual([o.storage.mode, o.storage.ok], ['data.json file', true]);
    const text = JSON.stringify(o);
    assert.ok(!/"(hash|salt|tokenVersion)"/.test(text), 'no passwords or secrets');

    // ---- managing staff ----
    const ravi = o.staff[0];
    const staffLogin = (password = 'curry-leaves-9') => call('/api/account/login', { method: 'POST', body: { username: 'ravi', password } });
    const pcall = (action, body, cookie = pa) => call('/api/platform/staff/' + action, { method: 'POST', body, cookie });
    assert.strictEqual((await pcall('suspend', { id: ravi.id, suspended: true }, shop.cookie)).status, 401, 'only platform admins');
    assert.strictEqual((await pcall('suspend', { id: 'nope', suspended: true })).status, 404);
    // Suspend: signed out at once, can't sign in, the owner no longer sees them; reactivate brings them back.
    let sc = (await staffLogin()).cookie;
    assert.strictEqual((await call('/api/me', { cookie: sc })).body.user.username, 'ravi');
    assert.strictEqual((await pcall('suspend', { id: ravi.id, suspended: true })).status, 200);
    assert.strictEqual((await call('/api/me', { cookie: sc })).body.user, null, 'signed out');
    assert.strictEqual((await staffLogin()).status, 401);
    let ownerView = (await call('/api/admin/accounts', { cookie: shop.cookie })).body.accounts;
    assert.deepStrictEqual(ownerView.map((a) => [a.username, a.suspended, a.suspendedBy]), [['ravi', true, 'support']], 'the owner sees who support suspended');
    r = await call('/api/admin/accounts/suspend', { method: 'POST', body: { id: ravi.id, suspended: false }, cookie: shop.cookie });
    assert.deepStrictEqual([r.status, r.body.error], [403, 'Supply List support suspended this account, so only they can reactivate it.']);
    r = await call('/api/platform/overview', { cookie: pa });
    assert.deepStrictEqual([r.body.staff[0].disabled, r.body.totals.staff, r.body.businesses.find((b) => b.code === shop.code).staff], [true, 0, 0]);
    assert.strictEqual((await pcall('suspend', { id: ravi.id, suspended: false })).status, 200);
    assert.strictEqual((await staffLogin()).status, 200);
    // New password: signed out everywhere, the old one stops working.
    sc = (await staffLogin()).cookie;
    assert.strictEqual((await pcall('password', { id: ravi.id, password: 'short' })).status, 400);
    assert.strictEqual((await pcall('password', { id: ravi.id, password: 'new-masala-77' })).status, 200);
    assert.strictEqual((await call('/api/me', { cookie: sc })).body.user, null);
    assert.strictEqual((await staffLogin()).status, 401);
    assert.strictEqual((await staffLogin('new-masala-77')).status, 200);
    // Move to another business (by its business ID).
    assert.strictEqual((await pcall('move', { id: ravi.id, businessCode: 'ZZZZ-ZZZZ' })).status, 400);
    assert.strictEqual((await pcall('move', { id: ravi.id, businessCode: shop.code })).status, 400, 'already there');
    assert.strictEqual((await pcall('move', { id: ravi.id, businessCode: boss.code.toLowerCase() })).status, 200);
    sc = (await staffLogin('new-masala-77')).cookie;
    assert.deepStrictEqual((await call('/api/me', { cookie: sc })).body.user.restaurants, [boss.id]);
    assert.deepStrictEqual((await call('/api/admin/accounts', { cookie: boss.cookie })).body.accounts.map((a) => a.username), ['ravi']);
    assert.deepStrictEqual((await call('/api/admin/accounts', { cookie: shop.cookie })).body.accounts, []);
    // Both businesses see what support did, in their activity.
    const acts = async (c) => (await call('/api/admin/activity', { cookie: c })).body;
    const shopActs = JSON.stringify(await acts(shop.cookie)), bossActs = JSON.stringify(await acts(boss.cookie));
    for (const w of ['"suspended"', '"reactivated"', '"password"', '"moved-out"']) assert.ok(shopActs.includes(w), w);
    assert.ok(shopActs.includes('Supply List support'));
    assert.ok(bossActs.includes('"moved-in"') && bossActs.includes('Corner Cafe'));
    // Delete: needs the username typed.
    const tmp = await call('/api/account/register', { method: 'POST', body: { businessId: shop.code, name: 'Temp Person', username: 'temp1', password: 'curry-leaves-9' } });
    const tmpId = (await call('/api/platform/overview', { cookie: pa })).body.staff.find((u) => u.username === 'temp1').id;
    assert.deepStrictEqual([(await pcall('delete', { id: tmpId, confirm: 'nope' })).body.error], ['Type the username (temp1) to confirm']);
    assert.strictEqual((await pcall('delete', { id: tmpId, confirm: 'temp1' })).status, 200);
    assert.strictEqual((await call('/api/me', { cookie: tmp.cookie })).body.user, null);
    assert.ok(!(await call('/api/platform/overview', { cookie: pa })).body.staff.some((u) => u.username === 'temp1'));
    // A suspended account keeps its username: nobody else can register it meanwhile.
    assert.strictEqual((await pcall('suspend', { id: ravi.id, suspended: true })).status, 200);
    const other = await call('/api/account/register', { method: 'POST', body: { businessId: shop.code, name: 'Other Ravi', username: 'ravi', password: 'curry-leaves-9' } });
    assert.strictEqual(other.status, 409, 'the username stays reserved');
    assert.strictEqual((await pcall('suspend', { id: ravi.id, suspended: false })).status, 200);
    // Back where the rest of this test expects: ravi in Corner Cafe, with the first password.
    assert.strictEqual((await pcall('move', { id: ravi.id, businessCode: shop.code })).status, 200);
    assert.strictEqual((await pcall('password', { id: ravi.id, password: 'curry-leaves-9' })).status, 200);

    // ---- backups ----
    r = await call('/api/platform/backups', { cookie: pa });
    assert.deepStrictEqual([r.status, r.body.where, r.body.keep.daily], [200, 'file', 14]);
    r = await call('/api/platform/backups', { method: 'POST', body: {}, cookie: pa });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const bk = r.body.backup;
    assert.strictEqual(bk.reason, 'manual');
    assert.ok(fs.existsSync(path.join(DATA_DIR, 'backups', bk.id)), 'kept next to data.json');
    // Download: the whole data, gzipped.
    r = await call(`/api/platform/backups/${bk.id}/download`, { cookie: pa });
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /attachment; filename="supply-list-backup-\d{4}-\d\d-\d\d-\d\d-\d\d\.json\.gz"/);
    const saved = JSON.parse(zlib.gunzipSync(r.buf).toString('utf8'));
    assert.deepStrictEqual(saved.businesses.map((b) => b.name).sort(), ['Boss Kitchen', 'Corner Cafe']);
    assert.strictEqual((await call(`/api/platform/backups/${bk.id}/download`, { cookie: shop.cookie })).status, 401);
    for (const bad of ['..%2Fdata.json', 'data.json', 'backup-x.json.gz', '..']) {
      assert.ok([404, 400].includes((await call(`/api/platform/backups/${bad}/download`, { cookie: pa })).status), bad);
    }

    // Restore: something added after the backup goes away; what was there is backed up first.
    const late = await register('Late Bistro', 'late@example.com');
    assert.strictEqual((await call('/api/platform/overview', { cookie: pa })).body.totals.businesses, 3);
    r = await call(`/api/platform/backups/${bk.id}/restore`, { method: 'POST', body: {}, cookie: pa });
    assert.deepStrictEqual([r.status, r.body.error], [400, 'Type RESTORE to confirm']);
    assert.strictEqual((await call(`/api/platform/backups/${bk.id}/restore`, { method: 'POST', body: { confirm: 'RESTORE' }, cookie: shop.cookie })).status, 401);
    assert.strictEqual((await call('/api/platform/backups/nope/restore', { method: 'POST', body: { confirm: 'RESTORE' }, cookie: pa })).status, 404);
    r = await call(`/api/platform/backups/${bk.id}/restore`, { method: 'POST', body: { confirm: 'RESTORE' }, cookie: pa });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.before.reason, 'before-restore');
    r = await call('/api/platform/overview', { cookie: pa });
    assert.deepStrictEqual(r.body.businesses.map((b) => b.name).sort(), ['Boss Kitchen', 'Corner Cafe']);
    assert.strictEqual((await call('/api/admin/check', { cookie: late.cookie })).status, 401, 'signed out: their account is not in the backup');
    const onDisk = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'data.json'), 'utf8'));
    assert.strictEqual(onDisk.businesses.length, 2, 'saved');
    // ...and undone with the backup made just before.
    const before = (await call('/api/platform/backups', { cookie: pa })).body.backups.find((b) => b.reason === 'before-restore');
    assert.strictEqual((await call(`/api/platform/backups/${before.id}/restore`, { method: 'POST', body: { confirm: 'RESTORE' }, cookie: pa })).status, 200);
    assert.strictEqual((await call('/api/platform/overview', { cookie: pa })).body.totals.businesses, 3);
    assert.strictEqual((await call('/api/admin/check', { cookie: late.cookie })).status, 200);

    // Daily backups: one a day; only the newest few of each kind are kept.
    const backups = require('./backups');
    const db = { items: [], businesses: [] };
    const d1 = await backups.daily(db);
    assert.strictEqual(d1.reason, 'daily');
    assert.strictEqual(await backups.daily(db), null, 'not twice in a day');
    for (let i = 0; i < 12; i++) { await backups.create(db, 'manual'); await new Promise((res) => setTimeout(res, 2)); }
    const all = await backups.list();
    assert.strictEqual(all.filter((b) => b.reason === 'manual').length, 10);
    assert.strictEqual(all.filter((b) => b.reason === 'daily').length, 1);

    // Restoring a backup from before the platform sign-in existed keeps the sign-in.
    const old = await backups.create({ items: [], businesses: [], owners: [], users: [] }, 'manual');
    r = await call(`/api/platform/backups/${old.id}/restore`, { method: 'POST', body: { confirm: 'RESTORE' }, cookie: pa });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call('/api/platform/overview', { cookie: pa });
    assert.deepStrictEqual([r.status, r.body.totals.businesses], [200, 0], 'still signed in');
    assert.strictEqual((await call('/api/platform/login', { method: 'POST', body: { email: 'boss@example.com', password: 'Another#Keeper2028' } })).status, 200);

    console.log('All platform and backup tests passed');
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
