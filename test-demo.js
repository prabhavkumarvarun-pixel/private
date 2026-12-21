'use strict';
// TEST_ACCOUNT_BUSINESS_ID=demo: a "Demo Kitchen" business that admin/admin signs in to, in the
// staff app and the admin console. Staff accounts and settings are locked for it.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-demo-'));
for (const k of ['REQUIRE_LOGIN', 'STAFF_CODE', 'KEEP_V1', 'ADMIN_PIN', 'V1_BUSINESS_ID', 'DATABASE_URL', 'PLATFORM_ADMINS', 'NO_TEST_ACCOUNT']) delete process.env[k];
process.env.TEST_ACCOUNT_BUSINESS_ID = 'demo';
const { createServer } = require('./server');
const owners = require('./owners');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let ip = 0;
  const call = async (p, { method = 'GET', body, cookie } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.9.0.${++ip % 250}`, ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = (r.headers.getSetCookie?.() || [])[0];
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, body: json, cookie: set && set.split(';')[0] };
  };
  try {
    assert.strictEqual((await call('/api/owner/me')).body.demo, true, 'the sign-in pages offer the demo');

    // ---- admin console ----
    let r = await call('/api/owner/login', { method: 'POST', body: { email: 'admin', password: 'admin' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.business.name, r.body.business.demo, r.body.owner.demo], ['Demo Kitchen', true, true]);
    const oc = r.cookie, biz = r.body.business;
    assert.strictEqual((await call('/api/owner/login', { method: 'POST', body: { email: 'admin', password: 'wrong' } })).status, 401);
    assert.strictEqual((await call('/api/admin/check', { cookie: oc })).body.demo, true);
    const items = (await call('/api/admin/items', { cookie: oc })).body.items;
    assert.ok(items.length >= 15 && items.some((i) => i.name === 'Basmati rice'), 'it starts with sample items');
    // What can be tried:
    assert.ok((await call('/api/admin/items', { method: 'POST', cookie: oc, body: { name: 'Ghee', category: 'Dairy' } })).status < 300);
    const sup = (await call('/api/admin/suppliers', { method: 'POST', cookie: oc, body: { name: 'Demo Farms' } })).body.supplier;
    assert.ok(sup?.id, 'supplier added');
    // With only one business on the server, the supplier still belongs to it: listed, and items can use it.
    assert.ok((await call('/api/admin/suppliers', { cookie: oc })).body.suppliers.some((x) => x.id === sup.id), 'supplier is listed');
    r = await call('/api/admin/items/' + items[0].id, { method: 'PUT', cookie: oc, body: { supplierId: sup.id } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual((await call('/api/admin/accounts', { cookie: oc })).status, 200, 'staff accounts can be seen');
    // What is locked:
    for (const [p, method, body] of [
      ['/api/admin/accounts', 'POST', { name: 'X', username: 'xavier', password: 'long-enough-1' }],
      ['/api/admin/accounts/password', 'POST', { id: 'x', password: 'long-enough-1' }],
      ['/api/admin/accounts/suspend', 'POST', { id: 'x', suspended: true }],
      ['/api/admin/accounts?id=x', 'DELETE'],
      ['/api/admin/whatsapp', 'PUT', { [biz.id]: '+1 555 123 4567' }],
      ['/api/admin/order-days', 'PUT', { [biz.id]: { day: 1, time: '20:00', tz: 'UTC' } }],
      ['/api/admin/reminders', 'PUT', { [biz.id]: 3 }],
      ['/api/admin/about', 'PUT', { app: 'Hacked' }],
      ['/api/admin/brand', 'PUT', { color: '#be123c' }],
      ['/api/admin/receipts', 'POST', { week: '2026-12-21', image: 'data:image/jpeg;base64,AAAA', thumb: 'data:image/jpeg;base64,AAAA' }],
    ]) {
      r = await call(p, { method, body, cookie: oc });
      assert.strictEqual(r.status, 403, p);
      assert.match(r.body.error, /locked in the demo account/);
    }

    // ---- staff app: admin/admin is a staff account in the same business ----
    r = await call('/api/account/login', { method: 'POST', body: { username: 'admin', password: 'admin' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual((await call('/api/me', { cookie: r.cookie })).body.user.restaurants, [biz.id]);

    // ---- other businesses are untouched, and a real owner isn't affected ----
    r = await call('/api/owner/register', { method: 'POST', body: { type: 'commercial', businessName: 'Real Cafe', firstName: 'Sam', lastName: 'Lee', email: 'sam@example.com', password: 'Tamarind#Curry2027' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await call('/api/admin/whatsapp', { method: 'PUT', cookie: r.cookie, body: { [r.body.business.id]: '+1 555 123 4567' } })).status, 200);
    assert.ok(!(await call('/api/admin/items', { cookie: r.cookie })).body.items.some((i) => i.name === 'Ghee'));

    // ---- brand: a colour from the list and a small logo, which the staff app gets ----
    const sc = r.cookie, cafe = r.body.business;
    let b = await call('/api/admin/brand', { cookie: sc });
    assert.strictEqual(b.status, 200); assert.ok(b.body.colors.length >= 6);
    assert.strictEqual((await call('/api/admin/brand', { method: 'PUT', cookie: sc, body: { color: '#ff00ff' } })).status, 400, 'only the listed colours');
    assert.strictEqual((await call('/api/admin/brand', { method: 'PUT', cookie: sc, body: { logo: 'data:text/html;base64,PHNjcmlwdD4=' } })).status, 400, 'only pictures');
    const logo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    b = await call('/api/admin/brand', { method: 'PUT', cookie: sc, body: { color: '#be123c', logo } });
    assert.deepStrictEqual(b.body.brand, { color: '#be123c', logo });
    r = await call('/api/account/register', { method: 'POST', body: { businessId: cafe.code, name: 'Kim Park', username: 'kimp', password: 'saffron-tea-4' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual((await call('/api/restaurants', { cookie: r.cookie })).body.restaurants[0].brand, { color: '#be123c', logo });
    b = await call('/api/admin/brand', { method: 'PUT', cookie: sc, body: { color: null, logo: null } });
    assert.deepStrictEqual(b.body.brand, {});
    assert.strictEqual((await call('/api/restaurants', { cookie: r.cookie })).body.restaurants[0].brand, undefined, 'back to the default look');

    // ---- made once; off when the variable is removed ----
    assert.strictEqual(owners.setDemo(true, { createPlace: () => { throw new Error('made twice'); } }).id, biz.id);
    assert.strictEqual(owners.businesses().filter((b) => b.demo).length, 1);
    owners.setDemo(false);
    assert.strictEqual((await call('/api/owner/login', { method: 'POST', body: { email: 'admin', password: 'admin' } })).status, 401);
    assert.strictEqual((await call('/api/admin/check', { cookie: oc })).status, 401, 'signed out');
    assert.strictEqual((await call('/api/owner/me')).body.demo, undefined);

    console.log('All demo account tests passed');
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
