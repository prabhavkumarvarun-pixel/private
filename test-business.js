'use strict';
// Version 2: owners register a business (no PIN), get a business ID, staff join with it,
// and every business only ever sees its own data. Version 1.0 data stays archived.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { seedOwner, ownerCookie } = require('./test-owner');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-business-'));
process.env.DATA_DIR = DATA_DIR;
process.env.V1_BUSINESS_ID = 'ABCD-2345';
delete process.env.REQUIRE_LOGIN; delete process.env.STAFF_CODE; delete process.env.KEEP_V1; delete process.env.ADMIN_PIN;
// Version 1.0 data: CB, KCE, an uploaded item, a staff account and the admin/admin test account.
// Plus one business that the V1_BUSINESS_ID owner registered earlier.
fs.writeFileSync(path.join(DATA_DIR, 'data.json'), JSON.stringify({
  restaurants: [{ id: 'cb', name: 'CB' }, { id: 'kce', name: 'KCE' }, { id: 'old-1234', name: 'Old Place' }], starterAdded: true, extraItemsAdded: true, mainSuppliersAdded: true,
  businesses: [{ id: 'old-1234', code: 'ABCD-2345', name: 'Old Place', type: 'commercial', createdAt: '2026-12-01T00:00:00Z' }],
  items: [{ id: 'aaaaaa', name: 'Milk', category: 'Dairy', unit: '', restaurants: ['cb', 'kce'], active: true }],
  suppliers: [{ id: 'cccccc', name: 'Restaurant Depot', website: 'https://www.restaurantdepot.com' }],
  submissions: [],
  users: [(() => { const salt = 'ab'.repeat(16); return { id: '0123456789abcdef', username: 'old', name: 'Old Timer', salt, hash: require('crypto').scryptSync('old-password-1', salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex'), tokenVersion: 0 }; })()],
}));
seedOwner(DATA_DIR, ['old-1234']);
const { createServer } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = 'GET', body, cookie } = {}) => {
    const r = await fetch(base + p, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = (r.headers.getSetCookie?.() || [])[0];
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, body: json, cookie: set && set.split(';')[0], location: r.headers.get('location') };
  };
  const good = { type: 'commercial', businessName: 'Spice Garden', firstName: 'Maya', lastName: 'Rao', email: 'Maya@Example.com', password: 'Tamarind#Curry2027' };
  try {
    // ---- version 1.0 data is archived, the PIN and the test account are gone ----
    let saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'data.json'), 'utf8'));
    assert.deepStrictEqual(saved.archivedRestaurants.map((x) => x.id).sort(), ['cb', 'kce']);
    assert.ok(saved.items.find((i) => i.name === 'Milk').archived, 'uploaded items archived, kept');
    assert.strictEqual((await call('/api/account/login', { method: 'POST', body: { username: 'admin', password: 'admin' } })).status, 401, 'no test account');
    assert.strictEqual((await call('/api/admin/check')).status, 401);
    assert.strictEqual((await call('/api/admin/check')).body.owner, true, 'the console asks the owner to sign in');
    assert.strictEqual((await fetch(base + '/api/admin/check', { headers: { 'X-Admin-Pin': '1234' } })).status, 401, 'no PIN');
    assert.ok(!('adminPinLength' in (await call('/api/me')).body));
    assert.strictEqual((await call('/api/me')).body.adminIdleMinutes, 120, 'owners stay signed in for 2 hours without use by default');
    assert.deepStrictEqual((await call('/api/restaurants')).body.restaurants, [], 'no business names for strangers');

    // ---- registering a commercial business ----
    assert.strictEqual((await call('/api/owner/policy')).body.rules.length, 8);
    const reg = (over) => call('/api/owner/register', { method: 'POST', body: { ...good, ...over } });
    assert.match((await reg({ type: 'household' })).body.error, /coming soon/);
    assert.strictEqual((await reg({ type: '' })).status, 400);
    assert.match((await reg({ businessName: ' ' })).body.error, /business name/);
    assert.match((await reg({ firstName: '' })).body.error, /first name/);
    assert.match((await reg({ lastName: '42' })).body.error, /last name/);
    assert.match((await reg({ email: 'maya@' })).body.error, /email/);
    for (const [pw, why] of [['Short#1a', /12 characters/], ['alllowercase#123', /uppercase/], ['ALLUPPERCASE#123', /lowercase/], ['NoDigitsHere#abc', /number/],
      ['NoSymbols12345ab', /symbol/], ['Aaaaa#1234567', /4 times/], ['Maya#Tamarind123', /name, email/], ['Spicegarden#2027', /name, email/], ['MyPassword#2027', /common/], [' Tamarind#Curry2027', /space/]]) {
      const r = await reg({ password: pw });
      assert.strictEqual(r.status, 400, pw);
      assert.match(r.body.error, why, pw);
    }
    assert.match((await reg({ confirm: 'something-else' })).body.error, /match/);
    let r = await reg({ confirm: good.password });
    assert.strictEqual(r.status, 200);
    const code = r.body.business.code, owner1 = r.cookie;
    assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/, 'business ID like ABCD-2345');
    assert.strictEqual(r.body.owner.email, 'maya@example.com');
    assert.ok(owner1.startsWith('sl_owner='));
    saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'data.json'), 'utf8'));
    const o = saved.owners.find((x) => x.email === 'maya@example.com');
    assert.ok(o.hash.startsWith('$argon2id$v=19$m=19456,t=2,p=1$') && !o.salt && !JSON.stringify(o).includes(good.password), 'only an Argon2id hash is stored');
    assert.strictEqual(saved.businesses.find((b) => b.code === code).name, 'Spice Garden', 'the business ID is saved');
    assert.strictEqual((await reg({})).status, 409, 'one account per email');
    r = await call('/api/admin/check', { cookie: owner1 });
    assert.strictEqual(r.body.business.code, code);
    assert.strictEqual(r.body.owner.firstName, 'Maya');
    const rid = r.body.business.id;
    assert.deepStrictEqual((await call('/api/restaurants', { cookie: owner1 })).body.restaurants.map((x) => x.id), [rid]);
    assert.strictEqual((await call('/api/admin/suppliers', { cookie: owner1 })).body.suppliers.length, 4, 'starts with the usual suppliers');

    // ---- signing in and out ----
    assert.strictEqual((await call('/api/owner/login', { method: 'POST', body: { email: 'maya@example.com', password: 'nope' } })).status, 401);
    r = await call('/api/owner/login', { method: 'POST', body: { email: ' MAYA@example.com ', password: good.password } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.business.code, code);
    assert.ok(/Max-Age=0/.test((await fetch(base + '/api/owner/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).headers.get('set-cookie')));
    assert.strictEqual((await call('/api/owner/me', { cookie: owner1 })).body.owner.firstName, 'Maya');

    // ---- staff join with the business ID ----
    const staff = (over) => call('/api/account/register', { method: 'POST', body: { username: 'ravi', name: 'Ravi', password: 'curry-leaves-9', ...over } });
    assert.match((await staff({})).body.error, /business ID/);
    assert.match((await staff({ businessId: 'ZZZZ-ZZZZ' })).body.error, /No business/);
    r = await staff({ businessId: code.toLowerCase().replace('-', ' ') });
    assert.strictEqual(r.status, 200, 'the ID works in any case, with or without the dash');
    assert.strictEqual(r.body.business.name, 'Spice Garden');
    const ravi = r.cookie;
    assert.deepStrictEqual((await call('/api/home', { cookie: ravi })).body.restaurants.map((x) => x.id), [rid]);
    assert.deepStrictEqual((await call('/api/restaurants', { cookie: ravi })).body.restaurants.map((x) => x.name), ['Spice Garden']);
    assert.strictEqual((await call('/api/admin/check', { cookie: ravi })).status, 401, 'staff are not owners');
    assert.deepStrictEqual((await call('/api/admin/accounts', { cookie: owner1 })).body.accounts.map((a) => a.username), ['ravi']);

    // The owner adds items; staff see them and send a list; the owner gets it.
    r = await call('/api/admin/items', { method: 'POST', cookie: owner1, body: { name: 'Basmati rice', category: 'Rice' } });
    assert.deepStrictEqual(r.body.item.restaurants, [rid]);
    const item = (await call(`/api/catalog?r=${rid}`, { cookie: ravi })).body.items[0];
    assert.strictEqual(item.name, 'Basmati rice');
    const week = (await call(`/api/config?r=${rid}`, { cookie: ravi })).body.nextWeek;
    assert.strictEqual((await call('/api/submit', { method: 'POST', cookie: ravi, body: { restaurant: rid, employee: 'Ravi', week, items: [{ itemId: item.id, qty: 2 }] } })).status, 200);
    r = await call(`/api/admin/summary?week=${week}`, { cookie: owner1 });
    assert.strictEqual(r.body.rows[0].total, 2, 'no restaurant needed: the owner sees their business');

    assert.strictEqual((await call('/board', { cookie: owner1 })).status, 200, 'the owner can open the staff app too');

    // ---- a second business sees none of it ----
    r = await reg({ businessName: 'Taj Express', email: 'sam@example.com', firstName: 'Sam', lastName: 'Lee' });
    const owner2 = r.cookie, code2 = r.body.business.code, rid2 = r.body.business.id;
    assert.notStrictEqual(code2, code);
    assert.deepStrictEqual((await call('/api/admin/items', { cookie: owner2 })).body.items, []);
    assert.deepStrictEqual((await call('/api/admin/accounts', { cookie: owner2 })).body.accounts, []);
    assert.deepStrictEqual((await call(`/api/admin/summary?week=${week}`, { cookie: owner2 })).body.rows, []);
    assert.strictEqual((await call(`/api/admin/summary?r=${rid}&week=${week}`, { cookie: owner2 })).status, 403);
    assert.strictEqual((await call('/api/admin/items/' + item.id, { method: 'PUT', cookie: owner2, body: { name: 'Mine now' } })).status, 404);
    assert.strictEqual((await call('/api/admin/order-days', { method: 'PUT', cookie: owner2, body: { [rid]: null } })).status, 403);
    assert.strictEqual((await call('/api/admin/accounts/password', { method: 'POST', cookie: owner2, body: { id: 'x', password: 'whatever-123' } })).status, 404);
    assert.deepStrictEqual(Object.keys((await call('/api/admin/reminders', { cookie: owner2 })).body.phones), [rid2]);
    assert.strictEqual((await call(`/api/catalog?r=${rid2}`, { cookie: ravi })).status, 403, "staff can't open another business");
    assert.strictEqual((await call('/api/admin/report', { cookie: owner2 })).body.restaurants.length, 1);
    await call('/api/admin/about', { method: 'PUT', cookie: owner2, body: { app: 'Taj notes' } });
    assert.notStrictEqual((await call(`/api/config?r=${rid}`, { cookie: ravi })).body.about.app, 'Taj notes', 'About is per business');

    // ---- an account from before version 2 joins with the ID ----
    r = await call('/api/account/login', { method: 'POST', body: { username: 'old', password: 'old-password-1' } });
    const old = r.cookie;
    r = await call('/api/home', { cookie: old });
    assert.deepStrictEqual(r.body.restaurants, []);
    assert.strictEqual(r.body.linked, false, 'the home page asks for the business ID');
    assert.strictEqual((await call(`/api/catalog?r=${rid}`, { cookie: old })).status, 403);
    assert.match((await call('/api/account/join', { method: 'POST', cookie: old, body: { businessId: 'ZZZZ-2222' } })).body.error, /No business/);
    r = await call('/api/account/join', { method: 'POST', cookie: old, body: { businessId: code } });
    assert.strictEqual(r.body.business.name, 'Spice Garden');
    assert.deepStrictEqual((await call('/api/home', { cookie: old })).body.restaurants.map((x) => x.id), [rid]);
    assert.strictEqual((await call(`/api/catalog?r=${rid}`, { cookie: old })).status, 200);
    r = await staff({ username: 'asha', businessId: code2 });
    const asha = r.cookie;
    assert.strictEqual((await call('/api/account/join', { method: 'POST', cookie: asha, body: { businessId: code } })).status, 409, 'already in a business');
    assert.strictEqual((await call('/api/account/join', { method: 'POST', body: { businessId: code } })).status, 401);

    // ---- the archived version 1.0 list: only for the V1_BUSINESS_ID owner ----
    assert.strictEqual((await call('/api/admin/items', { cookie: owner1 })).body.archived['v1-uploaded-list'], 0);
    assert.strictEqual((await call('/api/admin/items/restore-archive', { method: 'POST', cookie: owner1, body: {} })).status, 404);
    const v1 = await ownerCookie(base);
    assert.strictEqual((await call('/api/admin/items', { cookie: v1 })).body.archived['v1-uploaded-list'], 1);
    assert.strictEqual((await call('/api/admin/items/restore-archive', { method: 'POST', cookie: v1, body: {} })).body.restored, 1);
    assert.ok((await call('/api/admin/items', { cookie: v1 })).body.items.some((i) => i.name === 'Milk'));
    assert.deepStrictEqual((await call('/api/admin/items', { cookie: owner1 })).body.items.map((i) => i.name), ['Basmati rice'], 'not in other businesses');
    assert.strictEqual((await call('/api/admin/suppliers', { cookie: owner1 })).body.suppliers.filter((x) => x.id === 'cccccc').length, 0, "version 1.0 suppliers aren't shared");

    // Old links and sign-out without Okta
    assert.strictEqual((await call('/auth/logout')).location, '/?signout');
    // ---- the shopping list keeps each category together, even for items added to it later ----
    r = await reg({ businessName: 'Order Test', email: 'order@example.com', firstName: 'Ola', lastName: 'Test' });
    const o3 = r.cookie, rid3 = r.body.business.id;
    for (const [name, category] of [['Basmati rice', 'Rice'], ['Milk', 'Dairy'], ['Jasmine rice', 'Rice'], ['Ghee', 'Dairy']]) await call('/api/admin/items', { method: 'POST', cookie: o3, body: { name, category } });
    r = await staff({ username: 'olga', businessId: r.body.business.code });
    const olga = r.cookie, week3 = (await call(`/api/config?r=${rid3}`, { cookie: olga })).body.nextWeek;
    const cat3 = (await call(`/api/catalog?r=${rid3}`, { cookie: olga })).body.items;
    assert.strictEqual((await call('/api/submit', { method: 'POST', cookie: olga, body: { restaurant: rid3, employee: 'Olga', week: week3, items: cat3.map((i) => ({ itemId: i.id, qty: 1 })) } })).status, 200);
    r = await call(`/api/admin/summary?week=${week3}`, { cookie: o3 });
    assert.deepStrictEqual(r.body.rows.map((x) => x.name), ['Basmati rice', 'Jasmine rice', 'Milk', 'Ghee'], 'each category once, in order');

    console.log('All business tests passed');
  } finally {
    server.close();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
