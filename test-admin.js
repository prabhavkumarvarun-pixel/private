'use strict';
// Owner tools: suppliers, "much more than usual" alerts and the delivery check.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-admin-'));
process.env.KEEP_V1 = '1'; // tests are written around version 1.0 (CB, KCE and the uploaded item list)
const { seedOwner, ownerCookie } = require('./test-owner');
process.env.REQUIRE_LOGIN = 'off';

seedOwner(process.env.DATA_DIR);
const { createServer, nextWeekStart } = require('./server');
const addWeeks = (w, n) => { const d = new Date(w + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 7 * n); return d.toISOString().slice(0, 10); };

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const OWNER = await ownerCookie(base);
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const admin = { cookie: OWNER };
  const A = (p, opts = {}) => call(p, { ...opts, headers: admin });
  try {
    const items = (await call('/api/catalog?r=kce')).body.items;
    const onion = items.find((i) => i.name === 'Red onion') || items[0];
    const milk = items.find((i) => i.name === 'Milk') || items[1];

    // ---- suppliers ----
    assert.strictEqual((await call('/api/admin/suppliers')).status, 401, 'owner only');
    let r = await A('/api/admin/suppliers', { method: 'POST', body: { name: 'Fresh Veg Co', whatsapp: '+1 (555) 123-4567' } });
    assert.strictEqual(r.status, 200);
    const veg = r.body.supplier;
    assert.strictEqual(veg.whatsapp, '15551234567', 'number kept as digits');
    assert.strictEqual((await A('/api/admin/suppliers', { method: 'POST', body: { name: 'fresh veg co' } })).status, 409);
    assert.strictEqual((await A('/api/admin/suppliers', { method: 'POST', body: { name: ' ' } })).status, 400);
    assert.strictEqual((await A('/api/admin/items/' + onion.id, { method: 'PUT', body: { supplierId: 'nope' } })).status, 400);
    assert.strictEqual((await A('/api/admin/items/' + onion.id, { method: 'PUT', body: { supplierId: veg.id } })).body.item.supplierId, veg.id);
    assert.strictEqual((await A('/api/admin/suppliers')).body.suppliers.find((x) => x.id === veg.id).items, 1);

    // The main suppliers are there from the start, each with its website to sign in
    let all = (await A('/api/admin/suppliers')).body;
    for (const [n, host] of [['Restaurant Depot', 'restaurantdepot.com'], ['Walmart', 'business.walmart.com'], ['Costco', 'costcobusinessdelivery.com'], ['US Foods', 'usfoods.com']]) {
      assert.ok(all.suppliers.find((x) => x.name === n).website.includes(host), n);
    }
    assert.ok(all.suggestions.some((g) => g.name === 'Sysco'), 'other US suppliers suggested');
    r = await A('/api/admin/suppliers', { method: 'POST', body: { name: 'Sysco', website: 'shop.sysco.com' } });
    assert.strictEqual(r.body.supplier.website, 'https://shop.sysco.com/', 'https:// added');
    assert.ok(!(await A('/api/admin/suppliers')).body.suggestions.some((g) => g.name === 'Sysco'), 'added ones are no longer suggested');
    assert.strictEqual((await A('/api/admin/suppliers/' + veg.id, { method: 'PUT', body: { website: 'javascript:alert(1)' } })).status, 400, 'only web addresses');
    assert.strictEqual((await A('/api/admin/suppliers/' + veg.id, { method: 'PUT', body: { website: 'not a site' } })).status, 400);
    // Staff see names and links only, for suppliers with a website
    const staffSup = (await call('/api/suppliers?r=kce')).body.suppliers;
    assert.ok(staffSup.some((x) => x.name === 'Costco') && !staffSup.some((x) => x.id === veg.id));
    assert.deepStrictEqual(Object.keys(staffSup[0]).sort(), ['id', 'name', 'website']);
    assert.strictEqual((await A('/api/admin/suppliers/' + veg.id, { method: 'PUT', body: { name: 'Veg Co' } })).body.supplier.name, 'Veg Co');

    // ---- history: 2 of onions in two weeks, then 20 ----
    const w0 = nextWeekStart(), w1 = addWeeks(w0, 1), w2 = addWeeks(w0, 2);
    for (const [wk, qty] of [[w0, 2], [w1, 2], [w2, 20]]) {
      r = await call('/api/submit', { method: 'POST', body: { restaurant: 'kce', employee: 'Ravi', week: wk, items: [{ itemId: onion.id, qty }, { itemId: milk.id, qty: 4 }] } });
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    }
    let sum = (await A(`/api/admin/summary?r=kce&week=${w2}`)).body;
    const onionRow = sum.rows.find((x) => x.key === onion.id), milkRow = sum.rows.find((x) => x.key === milk.id);
    assert.strictEqual(onionRow.supplierId, veg.id, 'the list knows the supplier');
    assert.deepStrictEqual(onionRow.unusual, [{ restaurant: 'kce', qty: 20, usual: 2 }], '20 when it is usually 2 is flagged');
    assert.deepStrictEqual(milkRow.unusual, [], 'the usual amount is not flagged');
    assert.deepStrictEqual((await A(`/api/admin/summary?r=kce&week=${w0}`)).body.rows.find((x) => x.key === onion.id).unusual, [], '2 is normal');
    // Staff see the usual amount too, to warn before sending
    assert.ok((await call('/api/catalog?r=kce')).body.items.find((i) => i.id === onion.id).usual >= 2);

    // ---- delivery check ----
    const next = (await call('/api/config?r=kce')).body.nextWeek;
    const boardQty = async (id) => (await call(`/api/board?r=kce&week=${next}`)).body.lines.find((l) => l.itemId === id)?.qty || 0;
    assert.strictEqual((await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'all', week: w2, key: onion.id, status: 'ok' } })).status, 400, 'one restaurant at a time');
    r = await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'kce', week: w2, key: onion.id, status: 'missing' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.carried, 20);
    assert.strictEqual(await boardQty(onion.id), 20, 'missing items go on the next board');
    const line = (await call(`/api/board?r=kce&week=${next}`)).body.lines.find((l) => l.itemId === onion.id);
    assert.match(line.note, /Missing from the last delivery/);
    // Changed to short: 15 of 20 came, so 5 go on the board (not 20 + 5)
    r = await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'kce', week: w2, key: onion.id, status: 'short', got: 15 } });
    assert.strictEqual(r.body.carried, 5);
    assert.strictEqual(await boardQty(onion.id), 5);
    assert.strictEqual((await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'kce', week: w2, key: onion.id, status: 'short', got: 25 } })).status, 400, 'short means fewer than ordered');
    // Staff had already put 2 of milk on the board: missing milk adds to it, and undoing takes only that back
    await call('/api/board', { method: 'POST', body: { restaurant: 'kce', week: next, employee: 'Sam', lines: [{ itemId: milk.id, qty: 2 }] } });
    await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'kce', week: w2, key: milk.id, status: 'missing' } });
    assert.strictEqual(await boardQty(milk.id), 6);
    await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'kce', week: w2, key: milk.id, status: 'ok' } });
    assert.strictEqual(await boardQty(milk.id), 2, 'staff’s own 2 stay');
    // Cleared: nothing carried, mark gone
    await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'kce', week: w2, key: onion.id, status: null } });
    assert.strictEqual(await boardQty(onion.id), 0);
    sum = (await A(`/api/admin/summary?r=kce&week=${w2}`)).body;
    assert.deepStrictEqual(Object.keys(sum.delivery.kce), [milk.id]);
    assert.strictEqual(sum.delivery.kce[milk.id].status, 'ok');
    assert.strictEqual((await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'kce', week: w2, key: 'nope', status: 'ok' } })).status, 404);

    // Staff see what happened to what they asked for: bought, then arrived / short / missing
    let mine = (await call('/api/my-lists?r=kce')).body.lists.find((l) => l.week === w2);
    assert.strictEqual(mine.status[milk.id].s, 'arrived');
    assert.strictEqual(mine.status[onion.id], undefined, 'nothing done yet');
    await call('/api/admin/purchased?r=kce', { method: 'POST', headers: admin, body: { week: w2, key: onion.id, value: true } });
    mine = (await call('/api/my-lists?r=kce')).body.lists.find((l) => l.week === w2);
    assert.strictEqual(mine.status[onion.id].s, 'bought');
    assert.deepStrictEqual(mine.progress, { total: 2, bought: 2, arrived: 1, short: 0, missing: 0 });
    await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'kce', week: w2, key: onion.id, status: 'short', got: 5 } });
    mine = (await call('/api/my-lists?r=kce')).body.lists.find((l) => l.week === w2);
    assert.deepStrictEqual(mine.status[onion.id], { s: 'short', got: 5, ordered: 20 });
    await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'kce', week: w2, key: onion.id, status: 'missing' } });
    mine = (await call('/api/my-lists?r=kce')).body.lists.find((l) => l.week === w2);
    assert.deepStrictEqual([mine.status[onion.id].s, mine.progress.missing, mine.progress.bought], ['missing', 1, 1]);
    await A('/api/admin/delivery', { method: 'POST', body: { restaurant: 'kce', week: w2, key: onion.id, status: null } });

    // Removing a supplier leaves its items without one
    await A('/api/admin/suppliers/' + veg.id, { method: 'DELETE' });
    assert.strictEqual((await A('/api/admin/items')).body.items.find((i) => i.id === onion.id).supplierId, undefined);

    console.log('All owner tool tests passed');
  } finally {
    server.close();
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
