'use strict';
// The version 1.0 item list is archived: hidden from staff and the owner's item list,
// kept in data.json, and can be brought back.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-archive-'));
process.env.DATA_DIR = DATA_DIR;
process.env.ADMIN_PIN = '9999';
process.env.REQUIRE_LOGIN = 'off';
// An existing database from version 1.0: one uploaded item, one the owner added by hand.
fs.writeFileSync(path.join(DATA_DIR, 'data.json'), JSON.stringify({
  restaurants: [{ id: 'cb', name: 'CB' }, { id: 'kce', name: 'KCE' }], starterAdded: true, extraItemsAdded: true,
  items: [
    { id: 'aaaaaa', name: 'Milk', category: 'Dairy', unit: '', restaurants: ['cb', 'kce'], active: true },
    { id: 'bbbbbb', name: 'Saffron', category: 'Spices', unit: '', restaurants: ['cb'], active: true },
  ],
  submissions: [],
}));

const { createServer } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const A = (p, opts = {}) => call(p, { ...opts, headers: { 'X-Admin-Pin': '9999' } });
  try {
    // CB and KCE are archived, not erased. The app runs as one place, with no restaurant to pick.
    const places = (await call('/api/restaurants')).body.restaurants;
    assert.deepStrictEqual(places.map((x) => x.id), ['board']);
    assert.strictEqual((await call('/api/catalog?r=cb')).status, 400, 'CB is no longer open');
    assert.ok((await fetch(base + '/board')).ok, 'the staff app');
    const out = await fetch(base + '/auth/logout', { redirect: 'manual' });
    assert.strictEqual(out.headers.get('location'), '/?signout', 'without Okta, sign-out goes to the home page');
    const old = await fetch(base + '/cb', { redirect: 'manual' });
    assert.strictEqual(old.headers.get('location'), '/board', 'old CB links open the board');
    const saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'data.json'), 'utf8'));
    assert.deepStrictEqual(saved.archivedRestaurants.map((x) => x.id).sort(), ['cb', 'kce'], 'kept in the database');
    assert.ok(saved.archivedRestaurants.every((x) => x.archived === 'v1-uploaded-list'));

    // The uploaded items are archived and kept too.
    let r = await A('/api/admin/items');
    assert.deepStrictEqual(r.body.items.map((i) => i.name), ['Saffron'], 'only the hand-added item is left');
    assert.strictEqual(r.body.archived['v1-uploaded-list'], 1);
    const milk = saved.items.find((i) => i.name === 'Milk');
    assert.ok(milk && milk.active === false && milk.archived === 'v1-uploaded-list', 'kept in the database');
    assert.deepStrictEqual((await call('/api/catalog?r=board')).body.items, [], "Saffron was CB's: archived with it");

    // Everything works on the one board: add an item, send the board, see it on the owner's list.
    r = await A('/api/admin/items', { method: 'POST', body: { name: 'Rice', category: 'Dry Goods' } });
    assert.deepStrictEqual(r.body.item.restaurants, ['board']);
    const week = (await call('/api/config?r=board')).body.nextWeek;
    const rice = (await call('/api/catalog?r=board')).body.items.find((i) => i.name === 'Rice');
    assert.strictEqual((await call('/api/submit', { method: 'POST', body: { restaurant: 'board', employee: 'Asha', week, items: [{ itemId: rice.id, qty: 3 }] } })).status, 200);
    const sum = (await A(`/api/admin/summary?r=board&week=${week}`)).body;
    assert.strictEqual(sum.rows[0].name, 'Rice');
    assert.strictEqual(sum.rows[0].total, 3);

    // Bringing back the uploaded items puts them on the one board.
    assert.strictEqual((await call('/api/admin/items/restore-archive', { method: 'POST', body: {} })).status, 401, 'owner only');
    r = await A('/api/admin/items/restore-archive', { method: 'POST', body: { archive: 'v1-uploaded-list' } });
    assert.strictEqual(r.body.restored, 1);
    assert.ok((await call('/api/catalog?r=board')).body.items.some((i) => i.name === 'Milk'));
    assert.strictEqual((await A('/api/admin/items')).body.archived['v1-uploaded-list'], 0);
    console.log('All archive tests passed');
  } finally {
    server.close();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
