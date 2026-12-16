'use strict';
// Session timeout: staff sign-ins and the admin portal's unlock run out after a while without use.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-timeout-'));
process.env.KEEP_V1 = '1'; // tests are written around version 1.0 (CB, KCE and the uploaded item list)
const { seedOwner, ownerCookie } = require('./test-owner');
process.env.SESSION_IDLE_MINUTES = '0.05'; // 3 seconds
process.env.ADMIN_IDLE_MINUTES = '0.05';
process.env.SENT_EDIT_MINUTES = '0.05'; // sent lists can be changed for 3 seconds
delete process.env.STAFF_CODE;
delete process.env.REQUIRE_LOGIN;

seedOwner(process.env.DATA_DIR);
const { createServer } = require('./server');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const OWNER = await ownerCookie(base);
  const req = async (p, { method = 'GET', body, cookie, headers = {} } = {}) => {
    const r = await fetch(base + p, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }), ...headers }, body: body && JSON.stringify(body) });
    const set = (r.headers.getSetCookie?.() || []).find((c) => c.startsWith('sl_acct=') || c.startsWith('sl_owner='));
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

    // ---- admin console: the owner is signed out after a while without use ----
    const own = await ownerCookie(base);
    r = await req('/api/admin/check', { headers: { cookie: own } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await req('/api/admin/check', { headers: { cookie: cookie } })).status, 401, 'a staff cookie does not open the admin console');
    await wait(1200);
    r = await req('/api/admin/check', { headers: { cookie: own, 'X-Background': '1' } });
    assert.ok(!r.setCookie, 'background refresh does not extend it');
    r = await req('/api/admin/check', { headers: { cookie: own } });
    assert.ok(r.setCookie && r.setCookie.startsWith('sl_owner='), 'using the console extends it');
    const own2 = r.cookie;
    await wait(2300);
    r = await req('/api/admin/check', { headers: { cookie: own } });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.body.expired, true);
    assert.match(r.body.error, /Signed out after/);
    assert.strictEqual((await req('/api/admin/check', { headers: { cookie: own2 } })).status, 200);

    // ---- sent lists: changeable only for a while after sending ----
    r = await req('/api/account/login', { method: 'POST', body: { username: 'asha', password: 'tamarind-22' } });
    cookie = r.cookie;
    const cfg = (await req('/api/config?r=kce')).body;
    assert.strictEqual(cfg.sentEditMinutes, 0.05);
    const items = (await req('/api/catalog?r=kce', { cookie })).body.items;
    assert.strictEqual((await req('/api/board', { method: 'POST', cookie, body: { restaurant: 'kce', week: cfg.nextWeek, lines: [{ itemId: items[0].id, qty: 2 }] } })).status, 200);
    assert.strictEqual((await req('/api/board/send', { method: 'POST', cookie, body: { restaurant: 'kce', week: cfg.nextWeek } })).status, 200);
    let lists = (await req('/api/my-lists?r=kce', { cookie })).body.lists;
    let sent = lists[0];
    assert.strictEqual(sent.canEdit, true);
    assert.ok(Date.parse(sent.editUntil) > Date.now());
    r = await req('/api/sent/update', { method: 'POST', cookie, body: { restaurant: 'kce', id: sent.id, items: [{ itemId: items[0].id, qty: 5 }] } });
    assert.strictEqual(r.status, 200, 'can change it straight after sending');
    await wait(2000);
    r = await req('/api/account/login', { method: 'POST', body: { username: 'asha', password: 'tamarind-22' } }); cookie = r.cookie; // staff session is 3 s here too
    await wait(1200);
    lists = (await req('/api/my-lists?r=kce', { cookie })).body.lists;
    assert.strictEqual(lists.find((l) => l.id === sent.id).canEdit, false, 'locked once the time is up');
    r = await req('/api/sent/update', { method: 'POST', cookie, body: { restaurant: 'kce', id: sent.id, items: [{ itemId: items[0].id, qty: 9 }] } });
    assert.strictEqual(r.status, 403);
    assert.match(r.body.error, /can't be changed any more/);
    assert.strictEqual((await req('/api/sent/delete', { method: 'POST', cookie, body: { restaurant: 'kce', id: sent.id } })).status, 403, 'nor deleted');
    assert.strictEqual((await req('/api/my-lists?r=kce', { cookie })).body.lists.find((l) => l.id === sent.id).items[0].qty, 5, 'the earlier change stays');

    console.log('All timeout tests passed');
  } finally {
    server.close();
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
