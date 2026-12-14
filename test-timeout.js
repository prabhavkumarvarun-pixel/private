'use strict';
// Session timeout: staff sign-ins and the admin portal's unlock run out after a while without use.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-timeout-'));
process.env.ADMIN_PIN = '9999';
process.env.SESSION_IDLE_MINUTES = '0.05'; // 3 seconds
process.env.ADMIN_IDLE_MINUTES = '0.05';
delete process.env.STAFF_CODE;
delete process.env.REQUIRE_LOGIN;

const { createServer } = require('./server');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = async (p, { method = 'GET', body, cookie, headers = {} } = {}) => {
    const r = await fetch(base + p, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }), ...headers }, body: body && JSON.stringify(body) });
    const set = (r.headers.getSetCookie?.() || []).find((c) => c.startsWith('sl_acct='));
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, body: json, location: r.headers.get('location'), cookie: set && set.split(';')[0], setCookie: set, adminToken: r.headers.get('x-admin-token') };
  };
  try {
    const me = (await req('/api/me')).body;
    assert.strictEqual(me.sessionIdleMinutes, 0.05);
    assert.strictEqual(me.adminIdleMinutes, 0.05);

    // ---- staff: idle timeout ----
    let r = await req('/api/account/register', { method: 'POST', body: { name: 'Asha', username: 'asha', password: 'tamarind-22' } });
    assert.strictEqual(r.status, 200);
    let cookie = r.cookie;
    assert.match(r.setCookie, /Max-Age=3(;|$)/, 'the cookie lasts only the idle time');
    assert.strictEqual((await req('/api/home', { cookie })).status, 200);

    // Background polling does not keep the session alive...
    await wait(1200);
    r = await req('/api/home', { cookie, headers: { 'X-Background': '1' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.cookie, undefined, 'polling does not refresh the session');
    // ...but using the app does
    r = await req('/api/home', { cookie });
    assert.ok(r.cookie, 'using the app refreshes the session');
    const fresh = r.cookie;
    await wait(2300); // 3.5 s after sign-in: the first cookie ran out, the refreshed one has not
    assert.strictEqual((await req('/api/home', { cookie, headers: { 'X-Background': '1' } })).status, 401, 'old cookie timed out');
    assert.strictEqual((await req('/api/home', { cookie: fresh, headers: { 'X-Background': '1' } })).status, 200, 'refreshed cookie still works');

    // Timed out: the app says so, and the board page sends you to sign in with a note
    await wait(3200);
    r = await req('/api/home', { cookie: fresh });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.body.expired, true);
    assert.strictEqual(r.body.login, true);
    r = await req('/kce', { cookie: fresh });
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.location, '/?next=%2Fkce&timeout=1');
    // Never signed in: no timeout note
    assert.strictEqual((await req('/api/home')).body.expired, undefined);
    assert.strictEqual((await req('/kce')).location, '/?next=%2Fkce');

    // ---- admin portal: the PIN unlocks a short-lived token ----
    r = await req('/api/admin/check', { headers: { 'X-Admin-Pin': '9999' } });
    assert.strictEqual(r.status, 200);
    assert.ok(r.adminToken, 'the PIN gives an unlock token');
    let token = r.adminToken;
    assert.strictEqual((await req('/api/admin/check', { headers: { 'X-Admin-Token': token } })).status, 200, 'the token works without the PIN');
    assert.strictEqual((await req('/api/admin/check', { headers: { 'X-Admin-Token': token + 'x' } })).status, 401, 'a changed token does not');
    assert.strictEqual((await req('/api/admin/check', { headers: { 'X-Admin-Token': cookie.split('=')[1] } })).status, 401, 'a staff cookie is not an admin token');
    await wait(1200);
    r = await req('/api/admin/check', { headers: { 'X-Admin-Token': token, 'X-Background': '1' } });
    assert.strictEqual(r.adminToken, null, 'background refresh does not extend it');
    r = await req('/api/admin/check', { headers: { 'X-Admin-Token': token } });
    const token2 = r.adminToken;
    assert.ok(token2, 'using the portal extends it');
    await wait(2300);
    r = await req('/api/admin/check', { headers: { 'X-Admin-Token': token } });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.body.expired, true);
    assert.match(r.body.error, /Locked after/);
    assert.strictEqual((await req('/api/admin/check', { headers: { 'X-Admin-Token': token2 } })).status, 200);
    // Expired tokens are not counted as wrong PINs
    for (let i = 0; i < 12; i++) await req('/api/admin/check', { headers: { 'X-Admin-Token': token } });
    assert.strictEqual((await req('/api/admin/check', { headers: { 'X-Admin-Pin': '9999' } })).status, 200);

    console.log('All timeout tests passed');
  } finally {
    server.close();
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
