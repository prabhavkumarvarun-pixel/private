'use strict';
// Run with: npm test   (uses a throwaway data folder)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-test-'));
process.env.DATA_DIR = DATA_DIR;
process.env.KEEP_V1 = '1'; // tests are written around version 1.0 (CB, KCE and the uploaded item list)
const { seedOwner, ownerCookie } = require('./test-owner');
process.env.REQUIRE_LOGIN = 'off'; // accounts are tested in test-accounts.js

// Data saved by the first version (one restaurant, sample items) must carry over to CB.
fs.writeFileSync(path.join(DATA_DIR, 'data.json'), JSON.stringify({
  items: [
    { id: 'aaaaaa', name: 'Onions', category: 'Produce', unit: 'kg', active: true },
    { id: 'bbbbbb', name: 'Beef', category: 'Meat & Seafood', unit: 'kg', active: true },
    { id: 'cccccc', name: 'Owner special', category: 'Other', unit: 'packs', active: true },
    { id: 'dddddd', name: 'Milk', category: 'Dairy & Eggs', unit: 'litres', active: true },
  ],
  submissions: [{ id: 'ffffff', restaurantId: 'kce', week: '2026-11-30', employee: 'Board (sent by Prabhav)', employeeKey: 'board', items: [{ itemId: null, name: 'Foil', category: 'Other', unit: 'rolls', qty: 1, note: 'big · added by Ravi' }, { itemId: null, name: 'Wrap', category: 'Other', unit: 'rolls', qty: 1, note: 'added by Prabhav' }], note: '', submittedAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-10T00:00:00Z' },
    { id: 'eeeeee', week: '2026-11-30', employee: 'Old', items: [{ itemId: 'aaaaaa', name: 'Onions', category: 'Produce', unit: 'kg', qty: 3, note: '' }], note: '', submittedAt: '2026-12-10T00:00:00Z', updatedAt: '2026-12-10T00:00:00Z' }],
  purchased: { '2026-11-30': { aaaaaa: true } },
}));

// The Docker image (used on Railway) must contain every file the server loads.
{
  const copied = fs.readFileSync(path.join(__dirname, 'Dockerfile'), 'utf8').split('\n').filter((l) => l.startsWith('COPY ')).flatMap((l) => l.split(/\s+/).slice(1, -1));
  const seen = new Set(), todo = ['server.js'];
  while (todo.length) {
    const f = todo.pop(); if (seen.has(f)) continue; seen.add(f);
    for (const m of fs.readFileSync(path.join(__dirname, f), 'utf8').matchAll(/require\('\.\/([\w-]+)(?:\.js)?'\)/g)) todo.push(m[1] + '.js');
  }
  for (const f of seen) assert.ok(copied.includes(f), `Dockerfile does not copy ${f}: the app would crash on Railway`);
}

seedOwner(process.env.DATA_DIR);
const { createServer, nextWeekStart, autoSendBoards, localNow } = require('./server');

const weekStartOf1 = (w) => { const d = new Date(w + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 7); return d.toISOString().slice(0, 10); };

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const OWNER = await ownerCookie(base);
  const call = async (p, opts = {}) => {
    const r = await fetch(base + p, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
    return { status: r.status, body: await r.json() };
  };
  const admin = { cookie: OWNER };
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

    // ---- lists from the first board version: sender's name, no "added by" in notes ----
    {
      const old = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'data.json'))).submissions.find((x) => x.id === 'ffffff');
      assert.strictEqual(old.employee, 'Prabhav');
      assert.deepStrictEqual(old.items.map((l) => [l.note, l.by]), [['big', 'Ravi'], ['', 'Prabhav']]);
    }

    // ---- extra items, for both restaurants ----
    {
      const kce = (await call('/api/catalog?r=kce')).body.items, cb = (await call('/api/catalog?r=cb')).body.items;
      for (const n of ['Butter naan', 'Coke Zero', 'Biryani boxes 28 oz', 'Room freshener']) {
        assert.strictEqual(kce.filter((i) => i.name === n).length, 1, n + ' once at KCE');
        assert.strictEqual(cb.filter((i) => i.name === n).length, 1, n + ' once at CB');
      }
    }

    // ---- each restaurant sees its own items ----
    const { body: cfg } = await call('/api/config');
    const week = cfg.nextWeek;
    const { body: kceCat } = await call('/api/catalog?r=kce');
    const { body: cbCat } = await call('/api/catalog?r=cb');
    assert.ok(kceCat.items.every((i) => i.unit === "") && cbCat.items.every((i) => i.unit === ""), "items have no units (kg, litres...)");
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
    assert.ok(both.rows.find((x) => x.name === 'Saffron' && x.unit === '' && x.byRestaurant.kce === 20), 'no units: just a number');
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

    // ---- an open page with an old item id still saves (found by name); About can be changed ----
    {
      const wk = cfg.nextWeek;
      const it = (await call('/api/catalog?r=kce')).body.items[5];
      const v1 = (await call('/api/config?r=kce')).body.catalogVersion;
      assert.ok(v1, 'config has a catalog version');
      let r = await post('/api/board', { restaurant: 'kce', week: wk, employee: 'Ravi', lines: [{ itemId: 'oldid0000000', name: it.name, qty: 3 }] });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.lines.find((l) => l.itemId === it.id)?.qty, 3, 'stale id saved by name');
      assert.strictEqual(r.body.catalogVersion, v1);
      r = await post('/api/board', { restaurant: 'kce', week: wk, employee: 'Ravi', lines: [{ itemId: it.id, qty: 0 }] });
      assert.ok(!r.body.lines.some((l) => l.itemId === it.id));
      assert.strictEqual((await call('/api/admin/about', { method: 'PUT', body: JSON.stringify({ app: 'Test' }) })).status, 401);
      r = await call('/api/admin/about', { method: 'PUT', headers: admin, body: JSON.stringify({ app: 'Our app', founder: 'Test Founder', contact: 'a@b.c' }) });
      assert.strictEqual(r.body.about.app, 'Our app');
      assert.strictEqual(r.body.about.contact, 'a@b.c');
      assert.ok(!('founder' in r.body.about), 'founder details are no longer kept');
      assert.strictEqual((await call('/api/config')).body.about.contact, 'a@b.c');
      assert.strictEqual((await call('/api/admin/check', { headers: admin })).body.storageBroken, false);
    }
    // Restarting keeps everything and doesn't add the starter list twice
    // ---- the board: one shared list per restaurant and week ----
    {
      const wk = cfg.nextWeek;
      const kceItems = (await call('/api/catalog?r=kce')).body.items;
      const [i1, i2] = kceItems;
      let r = await post('/api/board', { restaurant: 'kce', week: wk, lines: [{ itemId: i1.id, qty: 2 }] });
      assert.strictEqual(r.status, 400, 'a name is needed');
      r = await post('/api/board', { restaurant: 'kce', week: wk, employee: 'Ravi', lines: [{ itemId: i1.id, qty: 2 }, { name: 'Banana leaves', unit: 'packs', qty: 1 }] });
      assert.strictEqual(r.status, 200);
      // Someone else adds at the same time: both changes stay.
      r = await post('/api/board', { restaurant: 'kce', week: wk, employee: 'Sam', lines: [{ itemId: i2.id, qty: 5, note: 'big bag' }] });
      assert.strictEqual(r.body.lines.length, 3);
      const line = (b, k) => b.lines.find((l) => l.key === k);
      assert.strictEqual(line(r.body, i1.id).by, 'Ravi');
      assert.strictEqual(line(r.body, i2.id).by, 'Sam');
      assert.strictEqual(line(r.body, 'custom:banana leaves').unit, '', 'staff-added items have no unit either');
      // Not visible to the other restaurant; the owner sees nothing sent yet but knows the board has items.
      assert.strictEqual((await call(`/api/board?r=cb&week=${wk}`)).body.lines.length, 0);
      let sum = (await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body;
      assert.ok(!sum.submissions.some((x) => x.employee.startsWith('Board')));
      assert.deepStrictEqual([sum.boards[0].items, sum.boards[0].unsent], [3, true]);
      // Removing a line, and a note for the owner
      r = await post('/api/board', { restaurant: 'kce', week: wk, employee: 'Ravi', lines: [{ name: 'Banana leaves', qty: 0 }], note: 'Freezer door is broken' });
      assert.strictEqual(r.body.lines.length, 2);
      assert.strictEqual(r.body.note, 'Freezer door is broken');
      // Sending it
      r = await post('/api/board/send', { restaurant: 'kce', week: wk, employee: 'Sam' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body.sentBy, 'Sam');
      // The board is cleared once sent; the owner gets the list, with who added each line.
      assert.strictEqual(r.body.lines.length, 0);
      assert.strictEqual(r.body.note, '');
      sum = (await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body;
      const sent = sum.submissions.find((x) => x.employee === 'Sam');
      assert.ok(sent);
      assert.strictEqual(sent.note, 'Freezer door is broken');
      assert.strictEqual(sent.items.find((x) => x.itemId === i2.id).note, 'big bag');
      assert.ok(sum.rows.find((x) => x.key === i1.id).requests.some((q) => q.employee === 'Ravi'), 'owner sees who added it');
      assert.strictEqual(sum.boards[0].unsent, false);
      // Something added later goes on the empty board, and sending it makes a second list.
      await post('/api/board', { restaurant: 'kce', week: wk, employee: 'Ravi', lines: [{ itemId: i1.id, qty: 4 }] });
      assert.strictEqual((await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body.boards[0].unsent, true);
      const before = sum.submissions.length, totalBefore = sum.rows.find((x) => x.key === i1.id).total;
      await post('/api/board/send', { restaurant: 'kce', week: wk, employee: 'Ravi' });
      sum = (await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body;
      assert.strictEqual(sum.submissions.length, before + 1);
      assert.strictEqual(sum.rows.find((x) => x.key === i1.id).total, totalBefore + 4);
      // Everyone at KCE sees every sent list, whatever name they typed, newest first.
      let sentLists = (await call('/api/my-lists?r=kce')).body.lists;
      assert.deepStrictEqual(sentLists.slice(0, 2).map((l) => l.employee), ['Ravi', 'Sam']);
      assert.ok(!(await call('/api/my-lists?r=cb')).body.lists.some((l) => l.employee === 'Sam'), 'not shown at CB');
      // Editing a sent list: add more, change an amount
      const first = sentLists[1];
      r = await post('/api/sent/update', { restaurant: 'kce', id: first.id, employee: 'Anna', items: [...first.items, { name: 'Banana leaves', unit: 'packs', qty: 2 }], note: first.note });
      assert.strictEqual(r.status, 200);
      sentLists = (await call('/api/my-lists?r=kce')).body.lists;
      const edited = sentLists.find((l) => l.id === first.id);
      assert.strictEqual(edited.items.length, 3);
      assert.strictEqual(edited.editedBy, 'Anna');
      assert.strictEqual(edited.items.find((x) => x.name === 'Banana leaves').by, 'Anna');
      assert.strictEqual(edited.items.find((x) => x.itemId === i1.id).by, 'Ravi', 'keeps who added it');
      assert.strictEqual((await post('/api/sent/update', { restaurant: 'cb', id: first.id, employee: 'Anna', items: first.items })).status, 404, 'not from another restaurant');
      assert.strictEqual((await post('/api/sent/update', { restaurant: 'kce', id: first.id, employee: 'Anna', items: [] })).status, 400);
      assert.strictEqual((await post('/api/sent/update', { restaurant: 'kce', id: 'eeeeee', employee: 'Anna', items: first.items })).status, 404);
      // Deleting a sent list, and undo
      const before2 = (await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body.submissions.length;
      assert.strictEqual((await post('/api/sent/delete', { restaurant: 'cb', id: first.id, employee: 'Anna' })).status, 404, 'not from another restaurant');
      assert.strictEqual((await post('/api/sent/delete', { restaurant: 'kce', id: first.id })).status, 400, 'a name is needed');
      assert.strictEqual((await post('/api/sent/delete', { restaurant: 'kce', id: first.id, employee: 'Anna' })).status, 200);
      assert.ok(!(await call('/api/my-lists?r=kce')).body.lists.some((l) => l.id === first.id));
      assert.strictEqual((await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body.submissions.length, before2 - 1, "gone from the owner's list");
      assert.strictEqual((await post('/api/sent/delete', { restaurant: 'kce', id: first.id, employee: 'Anna' })).status, 404);
      assert.strictEqual((await post('/api/sent/restore', { restaurant: 'kce', id: first.id, employee: 'Anna' })).status, 200);
      assert.ok((await call('/api/my-lists?r=kce')).body.lists.some((l) => l.id === first.id), 'undo brings it back');
      assert.strictEqual((await post('/api/sent/restore', { restaurant: 'kce', id: first.id, employee: 'Anna' })).status, 404);
      assert.strictEqual((await post('/api/sent/delete', { restaurant: 'cb', id: 'eeeeee', employee: 'Anna' })).status, 400, "a past week's list stays");
      // Week outside the allowed range
      assert.strictEqual((await post('/api/board', { restaurant: 'kce', week: '2020-01-06', employee: 'Ravi', lines: [] })).status, 400);
      // Clearing
      r = await post('/api/board', { restaurant: 'cb', week: wk, employee: 'Ravi', lines: [{ name: 'Foil', qty: 1 }] });
      r = await post('/api/board', { restaurant: 'cb', week: wk, employee: 'Ravi', clear: true });
      assert.strictEqual(r.body.lines.length, 0);

      // ---- order day: the board is sent automatically ----
      assert.strictEqual((await call('/api/admin/order-days', { method: 'PUT', headers: admin, body: JSON.stringify({ cb: { day: 9, time: '20:00' } }) })).status, 400);
      // Order day = tomorrow, 9 AM UTC.
      const now = new Date();
      const tomorrow = new Date(now.getTime() + 864e5);
      const td = localNow('UTC', tomorrow);
      r = await call('/api/admin/order-days', { method: 'PUT', headers: admin, body: JSON.stringify({ cb: { day: td.day, time: '09:00', tz: 'UTC' } }) });
      assert.strictEqual(r.status, 200);
      // The order made tomorrow is for the week after tomorrow.
      const d = new Date(td.date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 7 - ((d.getUTCDay() + 6) % 7));
      const orderWeek = d.toISOString().slice(0, 10);
      await post('/api/board', { restaurant: 'cb', week: orderWeek, employee: 'Ravi', lines: [{ name: 'Foil', qty: 3 }] });
      const at = (hhmm) => new Date(`${td.date}T${hhmm}:00Z`);
      autoSendBoards(at('08:59'));
      assert.strictEqual((await call(`/api/board?r=cb&week=${orderWeek}`)).body.sentAt, null, 'not before the time');
      autoSendBoards(at('09:01'));
      let b = (await call(`/api/board?r=cb&week=${orderWeek}`)).body;
      assert.strictEqual(b.sentBy, 'automatic, order day');
      assert.ok((await call(`/api/admin/summary?r=cb&week=${orderWeek}`, { headers: admin })).body.submissions.some((x) => x.employee === 'automatic, order day'));
      // Only once that day, even if something is added later
      await post('/api/board', { restaurant: 'cb', week: orderWeek, employee: 'Ravi', lines: [{ name: 'Foil', qty: 4 }] });
      autoSendBoards(at('10:00'));
      assert.strictEqual((await call(`/api/board?r=cb&week=${orderWeek}`)).body.sentAt, b.sentAt);
      // Saving the order day when the time already passed today doesn't send at once.
      r = await call('/api/admin/order-days', { method: 'PUT', headers: admin, body: JSON.stringify({ kce: { day: localNow('UTC').day, time: '00:00', tz: 'UTC' } }) });
      autoSendBoards();
      assert.strictEqual((await call(`/api/board?r=kce&week=${wk}`)).body.sentBy, 'Ravi', 'KCE board untouched');
      assert.ok((await call('/api/config?r=kce')).body.version);
      // After the order went out, staff move on to the next order's board.
      const { orderWeekFor } = require('./server');
      assert.strictEqual(orderWeekFor('cb', at('08:00')), orderWeek, 'before the time: this order');
      assert.strictEqual(orderWeekFor('cb', at('10:00')), weekStartOf1(orderWeek), 'after it was sent: the next one');
      assert.strictEqual(orderWeekFor('cb', new Date(at('10:00').getTime() - 864e5)), orderWeek, 'the day before: this order');
      // ---- prices and weekly spend ----
      {
        const adm = (m, p, b) => call(p, { method: m, headers: admin, body: b && JSON.stringify(b) });
        let sm = (await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body;
        const row = sm.rows.find((x) => x.key === i1.id);
        assert.strictEqual(row.cost, null, 'no price yet');
        assert.strictEqual((await adm('POST', '/api/admin/price', { restaurant: 'kce', week: wk, key: i1.id, price: 'abc' })).status, 400);
        await adm('POST', '/api/admin/price', { restaurant: 'kce', week: wk, key: i1.id, price: '$2.50' });
        sm = (await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body;
        const r2 = sm.rows.find((x) => x.key === i1.id);
        assert.strictEqual(r2.price, 2.5);
        assert.strictEqual(r2.cost, Math.round(r2.total * 2.5 * 100) / 100);
        assert.strictEqual(sm.estimated, sm.rows.reduce((t, x) => t + (x.cost || 0), 0));
        // The price also becomes the item's usual price, used for other weeks
        assert.strictEqual((await adm('GET', '/api/admin/items')).body.items.find((x) => x.id === i1.id).price, 2.5);
        // Setting a price in Manage items
        assert.strictEqual((await adm('PUT', '/api/admin/items/' + i2.id, { price: 4 })).body.item.price, 4);
        sm = (await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body;
        assert.strictEqual(sm.rows.find((x) => x.key === i2.id).price, 4);
        // Actually paid
        assert.strictEqual((await adm('POST', '/api/admin/spend', { restaurant: 'kce', week: wk, amount: '-5' })).status, 400);
        await adm('POST', '/api/admin/spend', { restaurant: 'kce', week: wk, amount: '1,234.50' });
        sm = (await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body;
        assert.strictEqual(sm.actual.kce, 1234.5);
        const sp = (await adm('GET', '/api/admin/spend?r=all')).body;
        const wrow = sp.weeks.find((w) => w.week === wk);
        assert.strictEqual(wrow.actual.kce, 1234.5);
        assert.strictEqual(wrow.estimated.kce, sm.estimated);
        assert.ok(sp.weeks.every((w, i) => i === 0 || sp.weeks[i - 1].week > w.week), 'newest first');
        assert.strictEqual((await call('/api/admin/spend?r=all')).status, 401, 'owner only');
        await adm('POST', '/api/admin/spend', { restaurant: 'kce', week: wk, amount: '' });
        assert.strictEqual((await call(`/api/admin/summary?r=kce&week=${wk}`, { headers: admin })).body.actual.kce, null);
      }

      // WhatsApp number for staff lists
      assert.strictEqual((await call('/api/admin/whatsapp', { method: 'PUT', headers: admin, body: JSON.stringify({ kce: '12' }) })).status, 400);
      assert.strictEqual((await call('/api/admin/whatsapp', { method: 'PUT', headers: { cookie: 'sl_owner=nope' }, body: JSON.stringify({ kce: '+1 555 123 4567' }) })).status, 401);
      await call('/api/admin/whatsapp', { method: 'PUT', headers: admin, body: JSON.stringify({ kce: '+1 (555) 123-4567' }) });
      assert.strictEqual((await call('/api/board?r=kce&week=' + wk)).body.whatsapp, '15551234567');
      assert.strictEqual((await call('/api/board?r=cb&week=' + wk)).body.whatsapp, null);
      await call('/api/admin/whatsapp', { method: 'PUT', headers: admin, body: JSON.stringify({ kce: '' }) });
      assert.strictEqual((await call('/api/board?r=kce&week=' + wk)).body.whatsapp, null);
      // Turning it off
      await call('/api/admin/order-days', { method: 'PUT', headers: admin, body: JSON.stringify({ kce: null }) });
      assert.strictEqual((await call('/api/board?r=kce&week=' + wk)).body.orderDay, null);
      assert.strictEqual((await call('/api/board?r=cb&week=' + wk)).body.orderDay.time, '09:00');
    }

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
