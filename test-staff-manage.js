'use strict';
// The owner manages their staff in the admin console: add an account, reset a password,
// suspend and reactivate, remove. Only in their own business; each change is in the activity.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-staff-'));
for (const k of ['REQUIRE_LOGIN', 'STAFF_CODE', 'KEEP_V1', 'ADMIN_PIN', 'V1_BUSINESS_ID', 'TEST_ACCOUNT_BUSINESS_ID', 'DATABASE_URL', 'PLATFORM_ADMINS']) delete process.env[k];
const { createServer } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let ip = 0;
  const call = async (p, { method = 'GET', body, cookie } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.3.0.${++ip % 250}`, ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = (r.headers.getSetCookie?.() || [])[0];
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, body: json, cookie: set && set.split(';')[0] };
  };
  const register = async (businessName, email) => {
    const r = await call('/api/owner/register', { method: 'POST', body: { type: 'commercial', businessName, firstName: 'Maya', lastName: 'Rao', email, password: 'Tamarind#Curry2027' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return { cookie: r.cookie, ...r.body.business };
  };
  const login = (username, password) => call('/api/account/login', { method: 'POST', body: { username, password } });
  try {
    const a = await register('Spice Garden', 'maya@example.com');
    const b = await register('Other Cafe', 'sam@example.com');
    const list = async (c = a.cookie) => (await call('/api/admin/accounts', { cookie: c })).body.accounts;

    // ---- add an account ----
    const add = (body, cookie = a.cookie) => call('/api/admin/accounts', { method: 'POST', body, cookie });
    assert.strictEqual((await add({ name: 'Ravi', username: 'ravi', password: 'curry-leaves-9' }, null)).status, 401);
    assert.deepStrictEqual((await add({ name: '', username: 'ravi', password: 'curry-leaves-9' })).body.error, 'Enter their name');
    assert.strictEqual((await add({ name: 'Ravi', username: 'r', password: 'curry-leaves-9' })).status, 400);
    assert.strictEqual((await add({ name: 'Ravi', username: 'ravi', password: 'short' })).status, 400);
    let r = await add({ name: '  Ravi   Kumar ', username: ' Ravi ', password: 'curry-leaves-9' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.account.name, r.body.account.username, r.body.account.addedBy], ['Ravi Kumar', 'ravi', 'Maya Rao']);
    const ravi = r.body.account.id;
    assert.strictEqual((await add({ name: 'Ravi 2', username: 'ravi', password: 'curry-leaves-9' })).status, 409);
    // They can sign in, in this business.
    let rc = (await login('ravi', 'curry-leaves-9')).cookie;
    assert.ok(rc);
    assert.deepStrictEqual((await call('/api/me', { cookie: rc })).body.user.restaurants, [a.id]);
    assert.deepStrictEqual((await list()).map((x) => x.username), ['ravi']);
    assert.deepStrictEqual(await list(b.cookie), [], 'not in the other business');

    // ---- only their own staff ----
    for (const [p, body] of [['/api/admin/accounts/suspend', { id: ravi, suspended: true }], ['/api/admin/accounts/password', { id: ravi, password: 'hacked-pass-1' }]]) {
      assert.strictEqual((await call(p, { method: 'POST', body, cookie: b.cookie })).status, 404, p);
    }
    assert.strictEqual((await call('/api/admin/accounts?id=' + ravi, { method: 'DELETE', cookie: b.cookie })).status, 404);

    // ---- suspend and reactivate ----
    r = await call('/api/admin/accounts/suspend', { method: 'POST', body: { id: ravi, suspended: true }, cookie: a.cookie });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await call('/api/me', { cookie: rc })).body.user, null, 'signed out at once');
    assert.strictEqual((await login('ravi', 'curry-leaves-9')).status, 401);
    let x = (await list())[0];
    assert.deepStrictEqual([x.suspended, x.suspendedBy], [true, 'owner'], 'still listed, marked suspended');
    assert.ok(x.suspendedAt);
    // A suspended account can still get a new password, or be removed.
    assert.strictEqual((await call('/api/admin/accounts/password', { method: 'POST', body: { id: ravi, password: 'new-masala-77' }, cookie: a.cookie })).status, 200);
    assert.strictEqual((await call('/api/admin/accounts/suspend', { method: 'POST', body: { id: ravi, suspended: false }, cookie: a.cookie })).status, 200);
    assert.strictEqual((await login('ravi', 'curry-leaves-9')).status, 401, 'old password');
    rc = (await login('ravi', 'new-masala-77')).cookie;
    assert.ok(rc);
    assert.strictEqual((await list())[0].suspended, undefined);

    // ---- remove ----
    assert.strictEqual((await call('/api/admin/accounts?id=' + ravi, { method: 'DELETE', cookie: a.cookie })).status, 200);
    assert.deepStrictEqual(await list(), []);
    assert.strictEqual((await call('/api/me', { cookie: rc })).body.user, null);

    // ---- all of it is in the activity, by the owner ----
    const acts = (await call('/api/admin/activity', { cookie: a.cookie })).body;
    const mine = JSON.stringify(acts).match(/"type":"staff-account"[^}]*/g) || [];
    for (const w of ['added', 'suspended', 'password', 'reactivated', 'deleted']) assert.ok(mine.some((e) => e.includes(`"what":"${w}"`)), w);
    assert.ok(JSON.stringify(acts).includes('"who":"Maya Rao"'));
    assert.ok(!JSON.stringify((await call('/api/admin/activity', { cookie: b.cookie })).body).includes('staff-account'));

    // ---- every other change, in the admin console and the staff app, is in the activity too ----
    const week = (() => { const d = new Date(); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); })();
    r = await call('/api/account/register', { method: 'POST', body: { businessId: a.code, name: 'Lena Fox', username: 'lena', password: 'saffron-tea-4' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual((await login('lena', 'saffron-tea-4')).status, 200);
    assert.strictEqual((await call('/api/owner/login', { method: 'POST', body: { email: 'maya@example.com', password: 'Tamarind#Curry2027' } })).status, 200);
    r = await call('/api/admin/suppliers', { method: 'POST', cookie: a.cookie, body: { name: 'Fresh Farms' } });
    assert.ok(r.status < 300, JSON.stringify(r.body));
    const supId = r.body.supplier.id;
    assert.ok((await call('/api/admin/suppliers/' + supId, { method: 'PUT', cookie: a.cookie, body: { name: 'Fresh Farms Co' } })).status < 300);
    r = await call('/api/admin/items', { method: 'POST', cookie: a.cookie, body: { name: 'Onions', category: 'Produce' } });
    const onion = (r.body.item || r.body.items?.[0] || {}).id;
    assert.ok(onion, JSON.stringify(r.body));
    assert.ok((await call('/api/admin/items/' + onion, { method: 'PUT', cookie: a.cookie, body: { name: 'Red onions', supplierId: supId } })).status < 300);
    assert.ok((await call('/api/admin/suppliers/' + supId, { method: 'DELETE', cookie: a.cookie })).status < 300);
    assert.ok((await call('/api/admin/spend', { method: 'POST', cookie: a.cookie, body: { restaurant: a.id, week, amount: '120.50' } })).status < 300);
    assert.ok((await call('/api/admin/reminders', { method: 'PUT', cookie: a.cookie, body: { [a.id]: 3 } })).status < 300);
    assert.ok((await call('/api/admin/whatsapp', { method: 'PUT', cookie: a.cookie, body: { [a.id]: '+1 555 123 4567' } })).status < 300);
    assert.ok((await call('/api/admin/order-days', { method: 'PUT', cookie: a.cookie, body: { [a.id]: { day: 1, time: '20:00', tz: 'UTC' } } })).status < 300);
    // Staff send a list; the owner prices a line and marks it bought.
    const lc = (await login('lena', 'saffron-tea-4')).cookie;
    r = await call('/api/submit', { method: 'POST', cookie: lc, body: { restaurant: a.id, employee: 'Lena', week, items: [{ itemId: onion, qty: 3 }] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok((await call(`/api/admin/price?r=${a.id}`, { method: 'POST', cookie: a.cookie, body: { week, key: onion, price: '2.40' } })).status < 300);
    assert.ok((await call(`/api/admin/price?r=${a.id}`, { method: 'POST', cookie: a.cookie, body: { week, key: onion, price: '2.50' } })).status < 300);
    assert.ok((await call(`/api/admin/purchased?r=${a.id}`, { method: 'POST', cookie: a.cookie, body: { week, key: onion, value: true } })).status < 300);
    // Changing the other business can't touch this one.
    assert.ok((await call('/api/admin/spend', { method: 'POST', cookie: b.cookie, body: { restaurant: a.id, week, amount: '1' } })).status >= 400);
    const all = (await call('/api/admin/activity', { cookie: a.cookie })).body.entries;
    const has = (type, f = () => true) => all.some((e) => e.type === type && f(e));
    assert.ok(has('staff-registered', (e) => e.who === 'Lena Fox'), 'staff sign-up');
    assert.ok(has('signed-in', (e) => e.who === 'Lena Fox' && e.role === 'staff'), 'staff sign-in');
    assert.ok(has('signed-in', (e) => e.who === 'Maya Rao' && e.role === 'owner'), 'owner sign-in');
    for (const w of ['added', 'changed', 'removed']) assert.ok(has('supplier', (e) => e.what === w), 'supplier ' + w);
    assert.ok(has('supplier', (e) => e.was === 'Fresh Farms' && e.name === 'Fresh Farms Co'));
    assert.ok(has('item-changed', (e) => e.item === 'Red onions' && /was “Onions”/.test(e.changes) && /supplier Fresh Farms Co/.test(e.changes)), JSON.stringify(all.filter((e) => e.type === 'item-changed')));
    assert.ok(has('spend', (e) => e.amount === 120.5 && e.week === week));
    assert.ok(has('send', (e) => e.who === 'Lena Fox' && e.n === 1), 'staff sending a list');
    assert.deepStrictEqual(all.filter((e) => e.type === 'price').map((e) => [e.item, e.price]), [['Red onions', 2.5]], 'typing a price again updates one entry');
    assert.ok(has('bought', (e) => e.item === 'Red onions' && e.value === true));
    for (const w of ['reminders', 'whatsapp', 'order-day']) assert.ok(has('settings', (e) => e.what === w), w);
    assert.ok(all.every((e) => e.id && e.who), 'every entry has an id and who did it');
    assert.ok(all.filter((e) => !['signed-in', 'staff-registered', 'send'].includes(e.type)).every((e) => e.who === 'Maya Rao'), 'the owner\'s own name, not "Owner"');
    assert.ok(!(await call('/api/admin/activity', { cookie: b.cookie })).body.entries.some((e) => e.type === 'spend'));

    console.log('All staff management tests passed');
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
