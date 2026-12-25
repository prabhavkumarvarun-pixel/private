'use strict';
// Sign-in cookies over HTTPS: __Host- name, HttpOnly, Secure, SameSite, signed, and the older name still works.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-cookie-'));
process.env.APP_URL = 'https://supply.example'; // as on Railway: the site is served over HTTPS
const { createServer } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, body, cookie) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    return { status: r.status, set: r.headers.getSetCookie(), body: await r.json().catch(() => null) };
  };
  const flags = (c) => c.split(';').slice(1).map((x) => x.trim().split('=')[0]);
  try {
    const own = await call('/api/owner/register', { type: 'commercial', businessName: 'Cookie Cafe', firstName: 'Ana', lastName: 'Silva', email: 'ana@example.com', password: 'Cardamom#Pod2027' });
    assert.strictEqual(own.status, 200);
    const oc = own.set.find((c) => c.startsWith('__Host-sl_owner='));
    assert.ok(oc, 'owner cookie has the __Host- name');
    for (const f of ['Path', 'HttpOnly', 'SameSite', 'Max-Age', 'Secure']) assert.ok(flags(oc).includes(f), 'owner cookie: ' + f);
    assert.ok(!/Domain=/i.test(oc), 'no Domain, so no other site can share it');
    assert.match(oc, /SameSite=Lax/);
    const ownerCookie = oc.split(';')[0];
    const me = async (c) => (await call('/api/owner/me', null, c)).body.owner?.email || null;
    assert.strictEqual(await me(ownerCookie), 'ana@example.com');
    // Changed by even one letter: refused (the cookie is signed).
    const v = ownerCookie.split('=')[1];
    const tampered = '__Host-sl_owner=' + v.slice(0, 5) + (v[5] === 'A' ? 'B' : 'A') + v.slice(6);
    assert.strictEqual(await me(tampered), null, 'a changed cookie is refused');
    // Signed in before the rename: the old name still works.
    assert.strictEqual(await me('sl_owner=' + v), 'ana@example.com', 'older name still accepted');

    const staff = await call('/api/account/register', { username: 'joe', name: 'Joe Bloggs', password: 'mustard-seeds-4', businessId: own.body.business.code });
    const sc = staff.set.find((c) => c.startsWith('__Host-sl_acct='));
    assert.ok(sc && flags(sc).includes('Secure') && flags(sc).includes('HttpOnly'), 'staff cookie');

    const out = await call('/api/owner/logout', {}, ownerCookie);
    assert.deepStrictEqual(out.set.map((c) => c.split('=')[0]).sort(), ['__Host-sl_owner', 'sl_owner'], 'signing out clears both names');
    assert.ok(out.set.every((c) => /Max-Age=0/.test(c)));
    // ---- Log out is for good, even if the phone brings the old cookie back ----
    // (Android saves cookies now and then: close the app right after logging out and it can restore them.)
    const login = async () => (await call('/api/account/login', { username: 'joe', password: 'mustard-seeds-4' })).set.find((c) => c.startsWith('__Host-sl_acct=')).split(';')[0];
    const phone = await login(), laptop = await login();
    const meStaff = async (c) => (await call('/api/me', null, c)).body.user?.username || null;
    assert.strictEqual(await meStaff(phone), 'joe');
    await call('/api/account/logout', {}, phone);
    assert.strictEqual(await meStaff(phone), null, 'the logged-out cookie no longer signs in, even if it comes back');
    assert.strictEqual(await meStaff(laptop), 'joe', 'other devices stay signed in');
    const ownerAgain = (await call('/api/owner/login', { email: 'ana@example.com', password: 'Cardamom#Pod2027' })).set.find((c) => c.startsWith('__Host-sl_owner=')).split(';')[0];
    assert.strictEqual(await me(ownerAgain), 'ana@example.com');
    await call('/api/owner/logout', {}, ownerAgain);
    assert.strictEqual(await me(ownerAgain), null, 'same for owners');
    assert.strictEqual(await meStaff(await login()), 'joe', 'signing in again works');
    // A phone holding an old sign-in that was logged out (under the older cookie name) next to a
    // fresh one: the old one must not hide the fresh one. (This kept a phone on the sign-in page.)
    const fresh = await login();
    const oldOne = 'sl_acct=' + phone.split('=').slice(1).join('=');
    assert.strictEqual(await meStaff(`${oldOne}; ${fresh}`), 'joe', 'old logged-out cookie first, fresh one second: signed in');
    assert.strictEqual(await meStaff(`${fresh}; ${phone}`), 'joe', 'the same name twice, stale one second: signed in');
    assert.strictEqual(await meStaff(`${phone}; ${fresh}`), 'joe', 'the same name twice, stale one first: signed in');
    assert.strictEqual((await call('/api/home', null, `${oldOne}; ${fresh}`)).status, 200, 'the home screen loads too');
    // And logging out from that phone ends both.
    await call('/api/account/logout', {}, `${oldOne}; ${fresh}`);
    assert.strictEqual(await meStaff(fresh), null);

    // Nothing secret in what the browser can read
    assert.ok(!JSON.stringify(own.body).match(/hash|salt|argon/i), 'no password hash in answers');
    console.log('All cookie tests passed');
  } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
