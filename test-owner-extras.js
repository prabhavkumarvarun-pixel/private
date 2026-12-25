'use strict';
// Owner extras: activity log, monthly report, order-day reminders.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-extras-'));
process.env.KEEP_V1 = '1'; // tests are written around version 1.0 (CB, KCE and the uploaded item list)
const { seedOwner, ownerCookie } = require('./test-owner');
process.env.REQUIRE_LOGIN = 'off';

seedOwner(process.env.DATA_DIR);
const { createServer, nextWeekStart, minutesToOrder, checkReminders, localNow } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const OWNER = await ownerCookie(base);
  const call = async (p, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const A = (p, opts = {}) => call(p, { ...opts, headers: { cookie: OWNER } });
  try {
    const items = (await call('/api/catalog?r=cb')).body.items;
    const [a, b] = items;
    const week = nextWeekStart();
    const board = (lines, employee = 'Asha') => call('/api/board', { method: 'POST', body: { restaurant: 'cb', employee, week, lines } });

    // ---- activity log ----
    assert.strictEqual((await call('/api/admin/activity?r=cb')).status, 401, 'owner only');
    await board([{ itemId: a.id, qty: 2 }]);
    await board([{ itemId: a.id, qty: 3 }]); // quick change by the same person: one entry
    await board([{ itemId: b.id, qty: 1 }], 'Ben');
    let log = (await A('/api/admin/activity?r=cb')).body.entries;
    assert.deepStrictEqual(log.map((e) => [e.who, e.type, e.item, e.to]), [['Ben', 'add', b.name, 1], ['Asha', 'add', a.name, 3]]);
    await board([{ itemId: b.id, qty: 0 }], 'Ben'); // added then removed straight away: nothing to show
    log = (await A('/api/admin/activity?r=cb')).body.entries;
    assert.strictEqual(log.length, 1);
    assert.strictEqual((await call('/api/board/send', { method: 'POST', body: { restaurant: 'cb', employee: 'Asha', week } })).status, 200);
    log = (await A('/api/admin/activity?r=cb')).body.entries;
    assert.deepStrictEqual([log[0].type, log[0].n, log[0].week], ['send', 1, week]);
    assert.strictEqual((await A('/api/admin/activity?r=kce')).body.entries.length, 0, 'only the chosen restaurant');
    const page = (await A('/api/admin/activity?r=cb&limit=1')).body;
    assert.ok(page.more && page.entries.length === 1);
    assert.strictEqual((await A('/api/admin/activity?r=cb&before=' + encodeURIComponent(page.entries[0].at))).body.entries.length, 1, 'older page');
    // Search and "who" are done on the server, so they cover the whole log, not one page.
    assert.deepStrictEqual((await A('/api/admin/activity?r=cb&limit=1&q=' + encodeURIComponent(a.name.toLowerCase()))).body.entries.map((e) => e.item), [a.name], 'search finds an older entry');
    assert.ok((await A('/api/admin/activity?r=cb&q=sent')).body.entries.every((e) => e.type === 'send'), 'search covers what the entry says');
    assert.deepStrictEqual((await A('/api/admin/activity?r=cb&who=Ben')).body.entries, []);
    assert.ok((await A('/api/admin/activity?r=cb')).body.people.includes('Asha'), 'the who list comes with the first page');
    assert.strictEqual((await A('/api/admin/activity?r=cb&before=' + encodeURIComponent(page.entries[0].at))).body.people, undefined, 'not with older pages');
    // Sent lists: a page at a time, with the total and the usual items worked out from all of them.
    const sent = (await call('/api/my-lists?r=cb')).body;
    assert.ok(sent.total >= 1 && sent.lists.length <= 10 && 'more' in sent);
    assert.ok(sent.usual.some((u) => u.itemId === a.id && u.qty === 3), 'usual items come from the server');
    assert.deepStrictEqual((await call('/api/my-lists?r=cb&before=' + encodeURIComponent(sent.lists.at(-1).submittedAt))).body.lists, [], 'nothing older');

    // ---- monthly report ----
    const rep = (await A('/api/admin/report?month=' + week.slice(0, 7))).body;
    assert.ok(rep.months.includes(week.slice(0, 7)));
    assert.deepStrictEqual(rep.weeks, [week]);
    const cb = rep.restaurants.find((r) => r.id === 'cb');
    assert.strictEqual(cb.lists, 1);
    assert.strictEqual(cb.qty, 3);
    assert.strictEqual(cb.top[0].name, a.name);
    assert.strictEqual(cb.categories[0].qty, 3);
    assert.strictEqual(rep.restaurants.find((r) => r.id === 'kce').qty, 0);
    assert.ok(rep.previous && rep.previous.restaurants.cb);
    assert.strictEqual((await A('/api/admin/report?month=2026-13')).status, 400);

    // ---- reminders ----
    assert.strictEqual((await A('/api/admin/reminders', { method: 'PUT', body: { cb: 100 } })).status, 400);
    assert.deepStrictEqual((await A('/api/admin/reminders', { method: 'PUT', body: { cb: 6 } })).body.reminders, { cb: 6 });
    assert.strictEqual((await A('/api/admin/reminders/test', { method: 'POST', body: { restaurant: 'cb' } })).status, 400, 'no phones yet');
    // Order day 3 hours from now (UTC)
    const later = new Date(Date.now() + 3 * 3600e3);
    const t = localNow('UTC', later);
    await A('/api/admin/order-days', { method: 'PUT', body: { cb: { day: t.day, time: t.time, tz: 'UTC' } } });
    const mins = minutesToOrder('cb');
    assert.ok(mins >= 179 && mins <= 180, 'about 3 hours: ' + mins);
    assert.strictEqual(minutesToOrder('kce'), null);
    assert.strictEqual((await call(`/api/board?r=cb&week=${week}`)).body.reminderHours, 6, 'staff see the setting');
    await checkReminders(); // within 6 hours, no phones: marks it as done without sending

    // Phones sign up and get their restaurant's message
    assert.ok((await call('/api/push/key')).body.key.length > 80);
    assert.strictEqual((await call('/api/push/subscribe', { method: 'POST', body: { restaurant: 'cb', employee: 'Asha', endpoint: 'http://x' } })).status, 400);
    const endpoint = 'https://push.example.com/abc';
    assert.strictEqual((await call('/api/push/subscribe', { method: 'POST', body: { restaurant: 'cb', employee: 'Asha', endpoint } })).status, 200);
    assert.strictEqual((await A('/api/admin/reminders')).body.phones.cb, 1);
    const msg = (await call('/api/push/message?endpoint=' + encodeURIComponent(endpoint))).body;
    assert.match(msg.title, /order goes out in 3 hours/);
    assert.match(msg.body, /Nothing is on the list yet/, 'the list was just sent');
    assert.strictEqual(msg.url, '/cb');
    await checkReminders(); // already reminded for this order: no second notification (and no network)
    await call('/api/push/unsubscribe', { method: 'POST', body: { endpoint } });
    assert.strictEqual((await A('/api/admin/reminders')).body.phones.cb, 0);
    assert.deepStrictEqual((await A('/api/admin/reminders', { method: 'PUT', body: { cb: null } })).body.reminders, {});

    // ---- clear the week's list ----
    await call('/api/submit', { method: 'POST', body: { restaurant: 'kce', employee: 'Ravi', week, items: [{ itemId: (await call('/api/catalog?r=kce')).body.items[0].id, qty: 2 }] } });
    assert.strictEqual((await call('/api/admin/clear-week?r=cb', { method: 'POST', body: { week } })).status, 401, 'owner only');
    let cl = await A('/api/admin/clear-week?r=cb', { method: 'POST', body: { week } });
    assert.strictEqual(cl.body.cleared, 1, 'only CB');
    assert.strictEqual((await A(`/api/admin/summary?r=cb&week=${week}`)).body.submissions.length, 0);
    assert.strictEqual((await A(`/api/admin/summary?r=kce&week=${week}`)).body.submissions.length, 1, 'KCE untouched');
    assert.strictEqual((await call('/api/my-lists?r=cb')).body.lists.length, 0, 'staff no longer see it');
    assert.strictEqual((await A('/api/admin/activity?r=cb')).body.entries[0].type, 'clear-sent');
    assert.strictEqual((await A('/api/admin/clear-week?r=cb', { method: 'POST', body: { week } })).status, 400, 'nothing left to clear');
    assert.strictEqual((await A('/api/admin/restore-lists', { method: 'POST', body: { ids: cl.body.ids } })).body.restored, 1, 'undo');
    assert.strictEqual((await A(`/api/admin/summary?r=cb&week=${week}`)).body.submissions.length, 1);
    assert.strictEqual((await A('/api/admin/restore-lists', { method: 'POST', body: { ids: cl.body.ids } })).status, 404, 'only once');
    cl = await A('/api/admin/clear-week?r=all', { method: 'POST', body: { week } });
    assert.strictEqual(cl.body.cleared, 2, 'both restaurants');

    console.log('All activity, report and reminder tests passed');
  } finally {
    server.close();
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
