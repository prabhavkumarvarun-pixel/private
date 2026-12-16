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
    let names = (await call('/api/catalog?r=cb')).body.items.map((i) => i.name);
    assert.deepStrictEqual(names, ['Saffron'], 'uploaded items hidden, hand-added kept');
    let r = await A('/api/admin/items');
    assert.deepStrictEqual(r.body.items.map((i) => i.name), ['Saffron']);
    assert.strictEqual(r.body.archived['v1-uploaded-list'], 1);
    const saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'data.json'), 'utf8'));
    const milk = saved.items.find((i) => i.name === 'Milk');
    assert.ok(milk && milk.active === false && milk.archived === 'v1-uploaded-list', 'kept in the database');
    assert.ok(saved.items.filter((i) => i.archived).every((i) => !i.active));

    assert.strictEqual((await call('/api/admin/items/restore-archive', { method: 'POST', body: {} })).status, 401, 'owner only');
    r = await A('/api/admin/items/restore-archive', { method: 'POST', body: { archive: 'v1-uploaded-list' } });
    assert.ok(r.body.restored >= 1);
    names = (await call('/api/catalog?r=cb')).body.items.map((i) => i.name);
    assert.ok(names.includes('Milk') && names.includes('Saffron'));
    assert.strictEqual((await A('/api/admin/items')).body.archived['v1-uploaded-list'], 0);
    console.log('All archive tests passed');
  } finally {
    server.close();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
