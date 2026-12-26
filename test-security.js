'use strict';
/**
 * Security test: the common attacks on a quickly built app, tried against a throwaway copy of this one
 * with two separate businesses (A and B). Each must fail:
 *   01 script in a name or note        02 changing an ID in the URL to another business's
 *   03 opening /admin APIs directly    04 API keys or secrets in the browser
 *   06 signing up with role/admin set  10 ordering -1 (or NaN, huge) items
 *   11 guessing passwords and codes    14 a script uploaded as "selfie.jpg"
 *   +  formulas in an exported spreadsheet
 * (05 AI prompts, 07-09 plans/payments/coupons: the app has none. 12 SQL: test-postgres.js.
 *  13 .env in git: test-secrets.js.)
 */
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const assert = require('assert');
const R = __dirname, PORT = 5994, base = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atk-'));
let ip = 0, fixedIp = null;
const call = async (p, { method, body, cookie, raw } = {}) => {
  const r = await fetch(base + p, { method: method || (body ? 'POST' : 'GET'), redirect: 'manual', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': fixedIp || '10.8.' + ((++ip >> 8) % 250) + '.' + (ip % 250), ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
  const set = (r.headers.getSetCookie?.() || [])[0]; const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, body: j, text: t, type: r.headers.get('content-type'), cookie: set && set.split(';')[0], h: r.headers };
};
const results = []; const out = (n, ok, msg) => { results.push({ n, ok, msg }); console.log(`${ok ? 'SAFE ' : 'OPEN!'} ${n}: ${msg}`); };
const seen = new Set();
const XSS = '<img src=x onerror="window.__pwned=1">';
(async () => {
  const srv = spawn(process.execPath, ['server.js'], { cwd: R, env: { ...process.env, LOG_LEVEL: 'error', PORT: String(PORT), DATA_DIR: dir, DATABASE_URL: '', TEST_ACCOUNT_BUSINESS_ID: '' }, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1500));
  try {
    const mk = async (biz, email, staff) => {
      const o = await call('/api/owner/register', { body: { type: 'commercial', businessName: biz, firstName: 'Maya', lastName: 'Rao', email, password: 'Tamarind#Curry2027', role: 'admin', platformAdmin: true, isAdmin: true } });
      if (!o.body.business) console.log('owner', o.status, o.text.slice(0,120));
      const oc = o.cookie, b = o.body.business;
      await call('/api/admin/items', { body: { name: XSS + ' Milk', category: 'Dairy<script>window.__pwned=2</script>' }, cookie: oc });
      const f = await call('/api/admin/items', { body: { name: '=HYPERLINK("http://evil.example","click")', category: '@SUM(1+1)' }, cookie: oc });
      const items = (await call('/api/admin/items', { cookie: oc })).body.items;
      const fItem = items.find((i) => i.name.includes('HYPERLINK'));
      const s0 = await call('/api/account/register', { body: { businessId: b.code, name: XSS, username: staff + 'x', password: 'curry-leaves-9' } }); if (s0.status !== 200) console.log('staff html name:', s0.status, s0.text.slice(0, 90));
      const s = await call('/api/account/register', { body: { businessId: b.code, name: 'Ravi Kumar', username: staff, password: 'curry-leaves-9', role: 'owner', admin: true, isOwner: true } });
      const wk = (await call(`/api/config?r=${b.id}`, { cookie: s.cookie })).body.nextWeek;
      await call('/api/board', { body: { restaurant: b.id, week: wk, employee: 'x', note: '=HYPERLINK("http://evil.example","click")', lines: [{ itemId: items[0].id, qty: 2 }, ...(fItem ? [{ itemId: fItem.id, qty: 1 }] : [])] }, cookie: s.cookie });
      await call('/api/board/send', { body: { restaurant: b.id, week: wk, employee: 'x' }, cookie: s.cookie });
      const lists = (await call(`/api/my-lists?r=${b.id}`, { cookie: s.cookie })).body.lists;
      if (!fItem) console.log('formula item refused:', f.status, f.text.slice(0, 80));
      return { oc, b, items: items.filter((i) => i !== fItem).concat(fItem ? [fItem] : []), sc: s.cookie, wk, lists, staffId: (await call('/api/admin/accounts', { cookie: oc })).body?.accounts?.[0]?.id };
    };
    const A = await mk('Alpha' + XSS, 'a@example.com', 'ravi'), B = await mk('Beta Cafe', 'b@example.com', 'sita');

    // 06 Sign up as admin
    const me = (await call('/api/account/me', { cookie: A.sc }));
    const r6a = await call('/api/admin/summary?r=' + A.b.id, { cookie: A.sc }), r6b = await call('/api/platform/overview', { cookie: A.oc });
    out('06 signup as admin', r6a.status >= 400 && r6b.status >= 400, `staff who sent role/admin fields -> admin API ${r6a.status}; owner who sent platformAdmin -> platform API ${r6b.status}`);

    // 03 /admin directly
    const adminApis = ['/api/admin/summary?r=' + A.b.id, '/api/admin/items', '/api/admin/accounts', '/api/admin/activity', '/api/admin/report', '/api/platform/overview', '/api/platform/backups', '/api/platform/jobs'];
    const no = []; for (const u of adminApis) { for (const c of [null, A.sc]) { const r = await call(u, { cookie: c }); if (r.status < 400) no.push(`${u} ${c ? 'staff' : 'nobody'} ${r.status}`); } }
    for (const u of ['/api/platform/overview', '/api/platform/backups']) { const r = await call(u, { cookie: A.oc }); if (r.status < 400) no.push(`${u} owner ${r.status}`); }
    const page = await call('/admin');
    out('03 /admin directly', !no.length, no.length ? no.join('; ') : `${adminApis.length} admin/platform APIs refuse nobody and staff (the /admin page itself is ${page.status}: an empty sign-in shell, no data)`);

    // 02 Change the ID in the URL (A's people poking at B)
    const idor = [];
    const tryIt = async (label, p, opt, good = (r) => r.status >= 400) => { const r = await call(p, opt); if (!good(r)) idor.push(`${label}: ${r.status} ${r.text.slice(0, 80)}`); };
    const bItem = B.items[0].id, bList = B.lists[0]?.id;
    await tryIt('owner A edits B item', `/api/admin/items/${bItem}`, { method: 'PUT', body: { name: 'hacked' }, cookie: A.oc });
    await tryIt('owner A deletes B item', `/api/admin/items/${bItem}`, { method: 'DELETE', cookie: A.oc });
    await tryIt('owner A deletes B list', `/api/admin/submissions/${bList}`, { method: 'DELETE', cookie: A.oc });
    await tryIt('owner A reads B summary', `/api/admin/summary?r=${B.b.id}`, { cookie: A.oc }, (r) => r.status >= 400 || !JSON.stringify(r.body).includes('Beta'));
    await tryIt('owner A resets B staff password', '/api/admin/accounts/password', { body: { id: B.staffId, password: 'owned-by-alpha-1' }, cookie: A.oc });
    await tryIt('owner A suspends B staff', '/api/admin/accounts/suspend', { body: { id: B.staffId, suspended: true }, cookie: A.oc });
    await tryIt('staff A reads B board', `/api/board?r=${B.b.id}&week=${B.wk}`, { cookie: A.sc }, (r) => r.status >= 400 || !JSON.stringify(r.body).includes(B.items[0].id));
    await tryIt('staff A writes B board', '/api/board', { body: { restaurant: B.b.id, week: B.wk, employee: 'x', lines: [{ itemId: bItem, qty: 9 }] }, cookie: A.sc });
    await tryIt('staff A reads B catalog', `/api/catalog?r=${B.b.id}`, { cookie: A.sc }, (r) => r.status >= 400 || !JSON.stringify(r.body).includes(bItem));
    await tryIt('staff A reads B lists', `/api/my-lists?r=${B.b.id}`, { cookie: A.sc }, (r) => r.status >= 400 || !(r.body.lists || []).length);
    await tryIt('staff A changes B list', '/api/sent/update', { body: { restaurant: B.b.id, id: bList, employee: 'x', lines: [{ itemId: bItem, qty: 50 }] }, cookie: A.sc });
    await tryIt('staff A deletes B list', '/api/sent/delete', { body: { restaurant: B.b.id, id: bList }, cookie: A.sc });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64').toString('base64');
    const rc = await call('/api/admin/receipts', { body: { restaurant: B.b.id, week: B.wk, image: 'data:image/png;base64,' + png, thumb: 'data:image/png;base64,' + png }, cookie: B.oc });
    await tryIt('owner A opens B receipt photo', `/api/admin/receipts/${rc.body?.receipt?.id}/photo`, { cookie: A.oc });
    const job = await call('/api/admin/reminders/test', { body: {}, cookie: B.oc });
    if (job.body?.job) await tryIt('owner A reads B job', `/api/jobs/${job.body.job.id ?? job.body.job}`, { cookie: A.oc });
    const stillB = (await call('/api/admin/items', { cookie: B.oc })).body.items.find((i) => i.id === bItem);
    const bLogin = await call('/api/account/login', { body: { businessId: B.b.code, username: 'sita', password: 'curry-leaves-9' } });
    out('02 change the ID in the URL', !idor.length && stillB && stillB.name.includes('Milk') && bLogin.status === 200, idor.length ? idor.join(' | ') : `14 cross-business tries all refused; B's item and staff password untouched`);

    // 10 Order -1 item, and other silly numbers
    const bad = [];
    for (const q of [-1, -0.01, 0, 1e9, 'NaN', 'Infinity', '1e400', null, '2; DROP', [5]]) {
      await call('/api/board', { body: { restaurant: A.b.id, week: A.wk, employee: 'x', lines: [{ itemId: A.items[0].id, qty: 3 }] }, cookie: A.sc });
      const r = await call('/api/board', { body: { restaurant: A.b.id, week: A.wk, employee: 'x', lines: [{ itemId: A.items[0].id, qty: q }] }, cookie: A.sc });
      const now = (await call(`/api/board?r=${A.b.id}&week=${A.wk}`, { cookie: A.sc })).body;
      const vals = JSON.stringify(now).match(/"qty":(-?[\d.e+]+|null)/g) || [];
      for (const v of vals) { const n = Number(v.split(':')[1]); if (!(n > 0 && n <= 100000)) bad.push(`board qty ${JSON.stringify(q)} -> ${v}`); }
    }
    for (const [u, b] of [['/api/admin/price', { itemId: A.items[0].id, price: -50 }], ['/api/admin/spend', { restaurant: A.b.id, week: A.wk, amount: -1000 }], ['/api/admin/delivery', { restaurant: A.b.id, week: A.wk, key: A.items[0].id, status: 'short', got: -5 }]]) {
      const r = await call(u, { body: b, cookie: A.oc }); if (r.status < 400) bad.push(`${u} accepted a negative number (${r.status} ${r.text.slice(0, 60)})`);
    }
    out('10 order -1 item', !bad.length, bad.length ? bad.join(' | ') : 'negative, zero, huge, NaN, Infinity and text quantities are all refused or dropped; negative price/spend/delivered refused');

    // 14 selfie.jpg.php
    const evil = Buffer.from('<?php system($_GET["c"]); ?><html><script>alert(1)</script>').toString('base64');
    const up = await call('/api/admin/receipts', { body: { restaurant: A.b.id, week: A.wk, image: 'data:image/jpeg;base64,' + evil, thumb: 'data:image/jpeg;base64,' + evil }, cookie: A.oc });
    let served = '';
    if (up.status === 200) { const g = await call(`/api/admin/receipts/${up.body.receipt.id}/photo`, { cookie: A.oc }); served = `stored and served as ${g.type}, nosniff=${g.h.get('x-content-type-options')}`; }
    const logo = await call('/api/admin/brand', { method: 'PUT', body: { logo: 'data:image/png;base64,' + evil }, cookie: A.oc });
    const php = await call('/selfie.jpg.php');
    out('14 selfie.jpg.php', up.status >= 400 && logo.status >= 400, `PHP/HTML disguised as a photo: receipt ${up.status}${served ? ' (' + served + ')' : ''}; logo ${logo.status}; the server never runs uploaded files (/selfie.jpg.php -> ${php.status})`);

    // 11 Login code guess
    fixedIp = '10.66.6.6';
    const seq = []; for (let i = 0; i < 12; i++) seq.push((await call('/api/owner/login', { body: { email: 'a@example.com', password: 'guess' + i } })).status);
    const right = (await call('/api/owner/login', { body: { email: 'a@example.com', password: 'Tamarind#Curry2027' } })).status;
    const sseq = []; for (let i = 0; i < 12; i++) sseq.push((await call('/api/account/login', { body: { businessId: A.b.code, username: 'ravi', password: 'guess' + i } })).status);
    const codes = []; for (let i = 0; i < 25; i++) codes.push((await call('/api/account/register', { body: { businessId: 'ZZZZ-' + String(1000 + i), name: 'x', username: 'u' + i, password: 'curry-leaves-9' } })).status);
    const pset = []; for (let i = 0; i < 12; i++) pset.push((await call('/api/platform/setup', { body: { code: 'AAAA-' + i, email: 'p@example.com', password: 'Platform#Pass2027' } })).status);
    fixedIp = null;
    const blocked = (a) => a.some((s) => s === 429 || s === 423);
    out('11 login code guess', blocked(seq) && right >= 400 && blocked(sseq) && blocked(codes) && blocked(pset), `owner password: ${seq.join(',')} then right password ${right} (locked); staff: ${sseq.join(',')}; business ID guessing: ${codes.slice(-6).join(',')}; platform setup code: ${pset.join(',')}`);

    // 04 API key in the browser
    const files = fs.readdirSync(R + '/public').filter((f) => /\.(js|html|json|webmanifest)$/.test(f));
    const leaks = [];
    const pats = [/-----BEGIN/, /sk-[A-Za-z0-9]{20}/, /AIza[0-9A-Za-z_-]{30}/, /AKIA[0-9A-Z]{16}/, /xox[bp]-/, /ghp_[A-Za-z0-9]{20}/, /postgres(ql)?:\/\/[^'"\s]*@/, /privateKey|private_key|client_secret|VAPID_PRIVATE|SESSION_SECRET/];
    for (const f of files) { const t = (await call('/' + f)).text; for (const p of pats) if (p.test(t)) leaks.push(`${f} ${p}`); }
    const pk = await call('/api/push/key', { cookie: A.sc });
    const apiText = JSON.stringify([pk.body, (await call('/api/config?r=' + A.b.id, { cookie: A.sc })).body, (await call('/api/admin/about', { cookie: A.oc })).body, (await call('/api/owner/me', { cookie: A.oc })).body]);
    for (const p of pats) if (p.test(apiText)) leaks.push('API answer ' + p);
    if (/passwordHash|"hash"|argon2/.test(JSON.stringify((await call('/api/admin/accounts', { cookie: A.oc })).body))) leaks.push('password hashes in /api/admin/accounts');
    out('04 API key in the browser', !leaks.length, leaks.length ? leaks.join(' | ') : `${files.length} page/script files and the API answers hold no keys, secrets or password hashes (the push key sent is the public half)`);

    // 01 Script in username (and in every other bit of text people type)
    const { chromium } = require('playwright');
    const browser = await chromium.launch(); const hits = [];
    try {
      for (const [who, ck, pages] of [['owner', A.oc, ['/admin', '/admin#list', '/admin#delivery', '/admin#people', '/admin#items', '/admin#activity', '/admin#report', '/admin#suppliers', '/admin#about', '/home']], ['staff', A.sc, ['/' + A.b.id, '/' + A.b.id + '#saved', '/home']]]) {
        const ctx = await browser.newContext(); const [n, ...v] = ck.split('=');
        await ctx.addCookies([{ name: n, value: v.join('='), url: base }]);
        const pg = await ctx.newPage(); pg.on('dialog', (d) => { hits.push(who + ' dialog ' + d.message()); d.dismiss(); });
        for (const u of pages) {
          await pg.goto(base + u); await pg.waitForLoadState('networkidle').catch(() => {}); await pg.waitForTimeout(700);
          if (u.includes('#')) { const tab = u.split('#')[1]; await pg.evaluate((t) => { const b = document.querySelector(`[data-tab="${t}"]`); if (b) b.click(); else if (t === 'saved') document.querySelector('[data-view="saved"], #histBtn')?.click(); }, tab); await pg.waitForTimeout(700); }
          const pw = await pg.evaluate(() => window.__pwned); const shown = await pg.evaluate(() => document.body.innerText.includes('<img src=x'));
          if (pw) hits.push(`${who} ${u}: script ran (${pw})`); if (shown) seen.add(u);
        }
        if (who === 'owner') {
          await pg.goto(base + '/admin'); await pg.waitForLoadState('networkidle').catch(() => {});
          await pg.evaluate(() => document.querySelector('[data-tab="list"]')?.click()); await pg.waitForTimeout(800);
          const [dl] = await Promise.all([pg.waitForEvent('download'), pg.evaluate(() => document.getElementById('csvBtn').click())]);
          const text = fs.readFileSync(await dl.path(), 'utf8');
          const cells = text.split(/\r\n/).flatMap((l) => l.match(/"(?:[^"]|"")*"/g) || []);
          const live = cells.filter((c) => /^"[=+@]/.test(c));
          out('01b formula in a spreadsheet', text.includes('HYPERLINK') && !live.length, live.length ? 'cells that would run in Excel: ' + live.join(' ') : 'a note like =HYPERLINK(...) is exported as plain text');
        }
        await ctx.close();
      }
    } finally { await browser.close(); }
    out('01 script in username', !hits.length, hits.length ? hits.join(' | ') : `text like <img onerror=...> in business, staff, item, category and note fields shows as plain text on ${seen.size} pages and never runs (${[...seen].join(', ')})`);

    const open = results.filter((r) => !r.ok);
    assert.deepStrictEqual(open.map((r) => r.n), [], 'attacks that got through');
    console.log(`All security tests passed (${results.length} attacks refused)`);
  } finally { srv.kill(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
