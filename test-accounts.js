'use strict';
// Staff accounts: register, sign in, sign out, owner resets and removes.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-acct-'));
process.env.KEEP_V1 = '1'; // tests are written around version 1.0 (CB, KCE and the uploaded item list)
const { seedOwner, ownerCookie } = require('./test-owner');
process.env.STAFF_CODE = '4242';
delete process.env.REQUIRE_LOGIN;

seedOwner(process.env.DATA_DIR);
const { createServer } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const OWNER = await ownerCookie(base);
  const req = async (p, { method = 'GET', body, cookie, headers = {} } = {}) => {
    const r = await fetch(base + p, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }), ...headers }, body: body && JSON.stringify(body) });
    const set = (r.headers.getSetCookie?.() || []).find((c) => c.startsWith('sl_acct='));
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, body: json, location: r.headers.get('location'), cookie: set && set.split(';')[0], setCookie: set };
  };
  const admin = { cookie: OWNER };
  try {
    // Home page is public; the board needs an account
    assert.strictEqual((await req('/')).status, 200);
    let r = await req('/kce');
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.location, '/?next=%2Fkce');
    assert.strictEqual((await req('/api/catalog?r=kce')).status, 401);
    assert.strictEqual((await req('/api/home')).status, 401);
    assert.strictEqual((await req('/api/me')).body.needsStaffCode, true);

    // Register: checks
    const good = { name: 'Ravi Kumar', username: 'Ravi', password: 'curry-leaf-9', code: '4242' };
    assert.strictEqual((await req('/api/account/register', { method: 'POST', body: { ...good, code: 'nope' } })).status, 403);
    assert.strictEqual((await req('/api/account/register', { method: 'POST', body: { ...good, password: 'short' } })).status, 400);
    assert.strictEqual((await req('/api/account/register', { method: 'POST', body: { ...good, username: 'a b' } })).status, 400);
    assert.strictEqual((await req('/api/account/register', { method: 'POST', body: { ...good, name: '  ' } })).status, 400);
    r = await req('/api/account/register', { method: 'POST', body: good });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.user.username, 'ravi');
    assert.ok(r.cookie && /HttpOnly/.test(r.setCookie) && /SameSite=Lax/.test(r.setCookie));
    const ravi = r.cookie;
    assert.strictEqual((await req('/api/account/register', { method: 'POST', body: { ...good, name: 'Other' } })).status, 409, 'username taken');

    // The password is not stored as typed
    const saved = fs.readFileSync(path.join(process.env.DATA_DIR, 'data.json'), 'utf8');
    assert.ok(!saved.includes('curry-leaf-9'));

    // Signed in: board works, name comes from the account
    assert.strictEqual((await req('/kce', { cookie: ravi })).status, 200);
    r = await req('/api/me', { cookie: ravi });
    assert.deepStrictEqual([r.body.user.name, r.body.user.username, r.body.user.account], ['Ravi Kumar', 'ravi', true]);
    r = await req('/api/home', { cookie: ravi });
    assert.deepStrictEqual(r.body.restaurants.map((x) => x.id), ['cb', 'kce']);
    const cfg = (await req('/api/config?r=kce')).body;
    const item = (await req('/api/catalog?r=kce', { cookie: ravi })).body.items[0];
    r = await req('/api/board', { method: 'POST', cookie: ravi, body: { restaurant: 'kce', week: cfg.nextWeek, employee: 'Someone else', lines: [{ itemId: item.id, qty: 2 }] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.lines[0].by, 'Ravi Kumar', 'name comes from the account, staff code not needed');
    assert.strictEqual((await req('/api/home', { cookie: ravi })).body.restaurants.find((x) => x.id === 'kce').onBoard, 1);

    // Tampered cookie is ignored
    assert.strictEqual((await req('/api/home', { cookie: ravi.slice(0, -2) + 'xx' })).status, 401);

    // Sign in: wrong password, right password, case-insensitive username
    assert.strictEqual((await req('/api/account/login', { method: 'POST', body: { username: 'ravi', password: 'wrong-pass' } })).status, 401);
    assert.strictEqual((await req('/api/account/login', { method: 'POST', body: { username: 'nobody', password: 'whatever1' } })).status, 401);
    r = await req('/api/account/login', { method: 'POST', body: { username: 'RAVI', password: 'curry-leaf-9' } });
    assert.strictEqual(r.status, 200);
    const ravi2 = r.cookie;

    // Too many wrong passwords are slowed down
    for (let i = 0; i < 8; i++) await req('/api/account/login', { method: 'POST', body: { username: 'ravi', password: 'bad' + i } });
    assert.strictEqual((await req('/api/account/login', { method: 'POST', body: { username: 'ravi', password: 'curry-leaf-9' } })).status, 429);

    // Sign out clears the cookie
    r = await req('/api/account/logout', { method: 'POST', body: {} });
    assert.ok(/Max-Age=0/.test(r.setCookie));

    // Owner: list, reset password (signs them out everywhere), remove
    assert.strictEqual((await req('/api/admin/accounts')).status, 401);
    r = await req('/api/admin/accounts', { headers: admin });
    assert.strictEqual(r.body.accounts.length, 2);
    assert.ok(r.body.accounts.every((a) => !('hash' in a) && !('salt' in a)));
    const id = r.body.accounts.find((a) => a.username === 'ravi').id;
    assert.strictEqual((await req('/api/admin/accounts/password', { method: 'POST', headers: admin, body: { id, password: 'x' } })).status, 400);
    assert.strictEqual((await req('/api/admin/accounts/password', { method: 'POST', headers: admin, body: { id, password: 'new-password-1' } })).status, 200);
    assert.strictEqual((await req('/api/home', { cookie: ravi2 })).status, 401, 'old sessions end after a reset');
    assert.strictEqual((await req('/api/admin/accounts?id=' + id, { method: 'DELETE', headers: admin })).status, 200);
    assert.strictEqual((await req('/api/admin/accounts', { headers: admin })).body.accounts.length, 1);

    // Test account admin/admin: works, the owner page warns, removing it ends it for good
    r = await req('/api/account/login', { method: 'POST', body: { username: 'admin', password: 'admin' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await req('/api/home', { cookie: r.cookie })).body.restaurants.length, 2, 'works for both restaurants');
    assert.strictEqual((await req('/api/admin/check', { headers: admin })).body.testAccount, true);
    const test = (await req('/api/admin/accounts', { headers: admin })).body.accounts.find((a) => a.test);
    assert.strictEqual(test.username, 'admin');
    await req('/api/admin/accounts?id=' + test.id, { method: 'DELETE', headers: admin });
    assert.strictEqual((await req('/api/admin/check', { headers: admin })).body.testAccount, false);
    assert.strictEqual((await req('/api/account/login', { method: 'POST', body: { username: 'admin', password: 'admin' } })).status, 401);

    // Guessing an owner's password is stopped after 8 wrong tries
    for (let i = 0; i < 8; i++) assert.strictEqual((await req('/api/owner/login', { method: 'POST', body: { email: 'owner@example.com', password: 'Wrong-pass-' + i } })).status, 401);
    r = await req('/api/owner/login', { method: 'POST', body: { email: 'owner@example.com', password: 'Correct-Horse-42!' } });
    assert.strictEqual(r.status, 429, 'even the right password waits after 8 wrong ones');
    // No PIN any more: the old header opens nothing
    assert.strictEqual((await req('/api/admin/check', { headers: { 'X-Admin-Pin': '9999' } })).status, 401);

    console.log('All account tests passed');
  } finally {
    server.close();
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
