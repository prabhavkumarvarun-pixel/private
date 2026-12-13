'use strict';
// Run with: npm test   (uses a throwaway data folder)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-test-'));
process.env.ADMIN_PIN = '9999';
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
  try {
    // next week always starts on a Monday after today
    for (const d of ['2026-12-13', '2026-12-14', '2026-12-19']) {
      const w = nextWeekStart(new Date(d + 'T12:00:00'));
      assert.strictEqual(new Date(w + 'T00:00:00').getDay(), 1, w);
      assert.ok(w > d);
    }

    const { body: cfg } = await call('/api/config');
    const week = cfg.nextWeek;
    const { body: cat } = await call('/api/catalog');
    const onions = cat.items.find((i) => i.name === 'Onions');
    const milk = cat.items.find((i) => i.name === 'Milk');

    let r = await call('/api/submit', { method: 'POST', body: JSON.stringify({ employee: 'Ravi', week, items: [{ itemId: onions.id, qty: 5, note: 'red' }, { itemId: milk.id, qty: 10 }] }) });
    assert.strictEqual(r.status, 200);
    r = await call('/api/submit', { method: 'POST', body: JSON.stringify({ employee: 'Anna', week, items: [{ itemId: onions.id, qty: 3 }, { name: 'Saffron', unit: 'g', qty: 20 }], note: 'Freezer making noise' }) });
    assert.strictEqual(r.status, 200);
    // Re-sending replaces, not duplicates (name is case-insensitive)
    r = await call('/api/submit', { method: 'POST', body: JSON.stringify({ employee: 'ravi', week, items: [{ itemId: onions.id, qty: 4 }, { itemId: 'nope', qty: 1 }, { itemId: milk.id, qty: -2 }] }) });
    assert.strictEqual(r.body.submission.items.length, 1);

    assert.strictEqual((await call('/api/admin/summary?week=' + week)).status, 401);
    const { body: sum } = await call('/api/admin/summary?week=' + week, { headers: admin });
    assert.strictEqual(sum.submissions.length, 2);
    const onionRow = sum.rows.find((x) => x.name === 'Onions');
    assert.strictEqual(onionRow.total, 7);
    assert.ok(sum.rows.find((x) => x.name === 'Saffron' && x.unit === 'g' && x.total === 20));
    assert.ok(!sum.rows.find((x) => x.name === 'Milk'));

    await call('/api/admin/purchased', { method: 'POST', headers: admin, body: JSON.stringify({ week, key: onionRow.key, value: true }) });
    const { body: sum2 } = await call('/api/admin/summary?week=' + week, { headers: admin });
    assert.strictEqual(sum2.rows.find((x) => x.name === 'Onions').purchased, true);

    // Owner manages items
    r = await call('/api/admin/items', { method: 'POST', headers: admin, body: JSON.stringify({ name: 'Basmati rice', category: 'Dry Goods', unit: 'bags' }) });
    assert.strictEqual(r.status, 200);
    await call('/api/admin/items/' + milk.id, { method: 'DELETE', headers: admin });
    const { body: cat2 } = await call('/api/catalog');
    assert.ok(cat2.items.some((i) => i.name === 'Basmati rice'));
    assert.ok(!cat2.items.some((i) => i.id === milk.id));

    // "Same as last list" finds the previous week
    const later = new Date(week + 'T00:00:00'); later.setDate(later.getDate() + 7);
    const nextW = `${later.getFullYear()}-${String(later.getMonth() + 1).padStart(2, '0')}-${String(later.getDate()).padStart(2, '0')}`;
    const { body: mine } = await call(`/api/my-list?employee=Anna&week=${nextW}`);
    assert.strictEqual(mine.current, null);
    assert.strictEqual(mine.previous.items.length, 2);

    // Path traversal is refused
    const t = await fetch(base + '/..%2fserver.js');
    assert.notStrictEqual(t.status, 200);

    console.log('All tests passed');
  } finally {
    server.close();
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
