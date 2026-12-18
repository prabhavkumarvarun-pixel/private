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

    console.log('All staff management tests passed');
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
