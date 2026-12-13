'use strict';
// Run with: npm test   (uses a throwaway data folder)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-test-'));
process.env.DATA_DIR = DATA_DIR;
process.env.ADMIN_PIN = '9999';

// Data saved by the first version (one restaurant, sample items) must carry over to CB.
fs.writeFileSync(path.join(DATA_DIR, 'data.json'), JSON.stringify({
  items: [
    { id: 'aaaaaa', name: 'Onions', category: 'Produce', unit: 'kg', active: true },
    { id: 'bbbbbb', name: 'Beef', category: 'Meat & Seafood', unit: 'kg', active: true },
    { id: 'cccccc', name: 'Owner special', category: 'Other', unit: 'packs', active: true },
    { id: 'dddddd', name: 'Milk', category: 'Dairy & Eggs', unit: 'litres', active: true },
  ],
  submissions: [{ id: 'eeeeee', week: '2026-11-30', employee: 'Old', items: [{ itemId: 'aaaaaa', name: 'Onions', category: 'Produce', unit: 'kg', qty: 3, note: '' }], note: '', submittedAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-10T00:00:00Z' }],
  purchased: { '2026-11-30': { aaaaaa: true } },
}));

const { createServer, nextWeekStart } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, opts = {}) => {
    const r = await fetch(base + p, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
    return { status: r.status, body: await r.json() };
  };
  const admin = { 'X-Admin-Pin': '9999' };
  const post = (p, body, headers = {}) => call(p, { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    // next week always starts on a Monday after today
    for (const d of ['2026-12-13', '2026-12-14', '2026-12-19']) {
      const w = nextWeekStart(new Date(d + 'T12:00:00'));
      assert.strictEqual(new Date(w + 'T00:00:00').getDay(), 1, w);
      assert.ok(w > d);
    }

    // ---- old data moved over ----
    const { body: rs } = await call('/api/restaurants');
    assert.deepStrictEqual(rs.restaurants.map((r) => r.id), ['cb', 'kce']);
    const { body: old } = await call('/api/admin/summary?r=cb&week=2026-11-30', { headers: admin });
    assert.strictEqual(old.rows[0].total, 3);
    assert.strictEqual(old.rows[0].purchased, true, 'old ticks belong to CB');
    const { body: allItems } = await call('/api/admin/items', { headers: admin });
    const byName = (n) => allItems.items.find((i) => i.name === n);
    assert.ok(byName('Onions'), 'used sample item stays');
    assert.ok(!byName('Beef'), 'unused sample item is hidden');
    assert.deepStrictEqual(byName('Owner special').restaurants, ['cb'], "owner's own item stays, for CB");
    assert.deepStrictEqual(byName('Milk').restaurants, ['cb', 'kce'], 'same name as a KCE item: shared, not duplicated');
    assert.strictEqual(allItems.items.filter((i) => i.name === 'Milk').length, 1);
    assert.ok(allItems.items.filter((i) => i.restaurants.includes('kce')).length >= 74);

    // ---- each restaurant sees its own items ----
    const { body: cfg } = await call('/api/config');
    const week = cfg.nextWeek;
    const { body: kceCat } = await call('/api/catalog?r=kce');
    const { body: cbCat } = await call('/api/catalog?r=cb');
    assert.ok(kceCat.items.some((i) => i.name === 'Momos sheets (Shanghai style)'));
    assert.ok(!kceCat.items.some((i) => i.name === 'Owner special'));
    assert.ok(cbCat.items.some((i) => i.name === 'Owner special'));
    assert.strictEqual((await call('/api/catalog?r=nope')).status, 400);
    assert.strictEqual((await call('/api/catalog')).status, 400);
    const breast = kceCat.items.find((i) => i.name === 'Chicken breast');
    const special = cbCat.items.find((i) => i.name === 'Owner special');

    // ---- staff send lists ----
    let r = await post('/api/submit', { restaurant: 'cb', employee: 'Ravi', week, items: [{ itemId: breast.id, qty: 10, note: 'skinless' }, { itemId: special.id, qty: 2 }] });
    assert.strictEqual(r.status, 200);
    r = await post('/api/submit', { restaurant: 'kce', employee: 'Anna', week, items: [{ itemId: breast.id, qty: 8 }, { itemId: special.id, qty: 5 }, { name: 'Saffron', unit: 'g', qty: 20 }], note: 'Freezer noisy' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.submission.items.length, 2, "KCE can't order a CB-only item");
    // Re-sending replaces, not duplicates (name is case-insensitive), and invalid lines are dropped
    r = await post('/api/submit', { restaurant: 'cb', employee: 'ravi', week, items: [{ itemId: breast.id, qty: 9 }, { itemId: 'nope', qty: 1 }, { itemId: special.id, qty: -2 }] });
    assert.strictEqual(r.body.submission.items.length, 1);
    // Staff can pick another week, but only a Monday, from this week up to 12 weeks ahead
    const shift = (w, days) => { const [y, m, d] = w.split('-').map(Number); const x = new Date(y, m - 1, d + days); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
    assert.strictEqual(cfg.firstWeek, shift(week, -7));
    assert.strictEqual(cfg.lastWeek, shift(cfg.firstWeek, 84));
    const okWeek = shift(week, 14);
    r = await post('/api/submit', { restaurant: 'cb', employee: 'Later', week: okWeek, items: [{ itemId: breast.id, qty: 1 }] });
    assert.strictEqual(r.status, 200);
    for (const bad of [shift(week, 1), shift(week, -14), shift(cfg.lastWeek, 7), '2026-13-40x']) {
      assert.strictEqual((await post('/api/submit', { restaurant: 'cb', employee: 'Later', week: bad, items: [{ itemId: breast.id, qty: 1 }] })).status, 400, bad);
    }
    // The same name at the other restaurant is a separate list
    r = await post('/api/submit', { restaurant: 'kce', employee: 'Ravi', week, items: [{ itemId: breast.id, qty: 1 }] });
    assert.strictEqual(r.status, 200);

    // ---- owner views ----
    assert.strictEqual((await call('/api/admin/summary?r=cb&week=' + week)).status, 401);
    const { body: cb } = await call('/api/admin/summary?r=cb&week=' + week, { headers: admin });
    assert.strictEqual(cb.submissions.length, 1);
    assert.strictEqual(cb.rows.find((x) => x.name === 'Chicken breast').total, 9);
    const { body: kce } = await call('/api/admin/summary?r=kce&week=' + week, { headers: admin });
    assert.strictEqual(kce.submissions.length, 2);
    assert.strictEqual(kce.rows.find((x) => x.name === 'Chicken breast').total, 9);
    const { body: both } = await call('/api/admin/summary?r=all&week=' + week, { headers: admin });
    const row = both.rows.find((x) => x.name === 'Chicken breast');
    assert.strictEqual(row.total, 18);
    assert.deepStrictEqual(row.byRestaurant, { cb: 9, kce: 9 });
    assert.ok(both.rows.find((x) => x.name === 'Saffron' && x.unit === 'g' && x.byRestaurant.kce === 20));
    const { body: weeks } = await call('/api/admin/weeks?r=all', { headers: admin });
    assert.strictEqual(weeks.weeks.find((w) => w.week === week).submissions, 3);
    assert.strictEqual((await call('/api/admin/summary?r=xyz&week=' + week, { headers: admin })).status, 400);

    // ---- ticking: per restaurant, or all at once from the combined view ----
    await post('/api/admin/purchased', { restaurant: 'cb', week, key: row.key, value: true }, admin);
    let s = (await call('/api/admin/summary?r=all&week=' + week, { headers: admin })).body;
    assert.strictEqual(s.rows.find((x) => x.key === row.key).purchased, false, 'KCE still needs it');
    await post('/api/admin/purchased', { restaurant: 'all', week, key: row.key, value: true }, admin);
    s = (await call('/api/admin/summary?r=kce&week=' + week, { headers: admin })).body;
    assert.strictEqual(s.rows.find((x) => x.key === row.key).purchased, true);

    // ---- managing the shared item list ----
    r = await post('/api/admin/items', { name: 'Paneer tikka mix', category: 'Spices', unit: 'packs', restaurants: ['kce'] }, admin);
    assert.deepStrictEqual(r.body.item.restaurants, ['kce']);
    assert.strictEqual((await post('/api/admin/items', { name: 'X', restaurants: [] }, admin)).status, 400);
    assert.strictEqual((await post('/api/admin/items', { name: 'chicken BREAST' }, admin)).status, 409);
    r = await call('/api/admin/items/' + breast.id, { method: 'PUT', headers: admin, body: JSON.stringify({ restaurants: ['cb'] }) });
    assert.deepStrictEqual(r.body.item.restaurants, ['cb']);
    assert.strictEqual((await call('/api/admin/items/' + breast.id, { method: 'PUT', headers: admin, body: JSON.stringify({ restaurants: [] }) })).status, 400);
    const kce2 = (await call('/api/catalog?r=kce')).body.items;
    assert.ok(kce2.some((i) => i.name === 'Paneer tikka mix'));
    assert.ok(!kce2.some((i) => i.name === 'Chicken breast'));
    await call('/api/admin/items/' + special.id, { method: 'DELETE', headers: admin });
    assert.ok(!(await call('/api/catalog?r=cb')).body.items.some((i) => i.id === special.id));

    // "Same as my last list" finds the previous week, at the same restaurant
    const later = new Date(week + 'T00:00:00'); later.setDate(later.getDate() + 7);
    const nextW = `${later.getFullYear()}-${String(later.getMonth() + 1).padStart(2, '0')}-${String(later.getDate()).padStart(2, '0')}`;
    const { body: mine } = await call(`/api/my-list?r=kce&employee=Anna&week=${nextW}`);
    assert.strictEqual(mine.current, null);
    assert.strictEqual(mine.previous.items.length, 2);
    assert.strictEqual((await call(`/api/my-list?r=cb&employee=Anna&week=${nextW}`)).body.previous, null);

    // Pages: /cb and /kce are the staff page; others 404; path traversal refused
    for (const pth of ['/', '/cb', '/KCE', '/admin']) assert.strictEqual((await fetch(base + pth)).status, 200, pth);
    assert.strictEqual((await fetch(base + '/xyz')).status, 404);
    assert.notStrictEqual((await fetch(base + '/..%2fserver.js')).status, 200);

    // Restarting keeps everything and doesn't add the starter list twice
    const count = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'data.json'))).items.length;
    delete require.cache[require.resolve('./server')];
    require('./server');
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'data.json'))).items.length, count);

    console.log('All tests passed');
  } finally {
    server.close();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
