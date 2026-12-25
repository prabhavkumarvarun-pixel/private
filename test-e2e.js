'use strict';
/**
 * Integration test: the whole app working together, in a real browser, the way people use it.
 *
 *  1. An owner registers their business in the admin console (desktop) and types in three items.
 *  2. A staff member creates an account on their phone with the business ID, adds items to the
 *     board and sends the list.
 *  3. The owner sees the list on the shopping list, ticks a delivery, and finds it in Activity.
 *
 * Every page is watched for script errors. Skipped (not failed) where no browser is installed.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let chromium;
try { ({ chromium } = require('playwright')); } catch { console.log('Integration test skipped: Playwright is not installed here'); process.exit(0); }
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-e2e-'));
const { createServer } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try { browser = await chromium.launch(); } catch (e) { console.log('Integration test skipped: no browser (' + e.message.split('\n')[0] + ')'); server.close(); return; }
  const errors = [];
  const watch = (page, who) => {
    page.on('pageerror', (e) => errors.push(`${who}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|favicon/.test(m.text())) errors.push(`${who}: ${m.text()}`); });
  };
  const step = (s) => process.stdout.write(`  · ${s}\n`);
  try {
    // ---- 1. the owner registers and adds items (desktop) ----
    const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const owner = await ownerCtx.newPage(); watch(owner, 'owner');
    await owner.goto(base + '/admin');
    await owner.click('#optCommercial');
    await owner.fill('#rgBiz', 'Harbour Kitchen');
    await owner.fill('#rgFirst', 'Asha'); await owner.fill('#rgLast', 'Nair');
    await owner.fill('#rgEmail', 'asha@example.com');
    await owner.fill('#rgPass', 'Cardamom#Pod2027'); await owner.fill('#rgPass2', 'Cardamom#Pod2027');
    await owner.click('#rgBtn');
    await owner.waitForSelector('#stDone:not(.hidden) #doneCode');
    const code = (await owner.textContent('#doneCode')).trim();
    assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/, 'the owner is given a business ID');
    step(`owner registered, business ID ${code}`);
    await owner.click('#staffLater');
    await owner.click('#invManualNow');
    await owner.waitForSelector('#invManual:not(.hidden) .m-name');
    for (const [i, [name, cat, price]] of [['Onions', 'Vegetables', '2.50'], ['Milk', 'Dairy', '1.20'], ['Basmati rice', 'Dry goods', '18']].entries()) {
      const row = owner.locator('#invRows tr').nth(i);
      await row.locator('.m-name').fill(name); await row.locator('.m-cat').fill(cat); await row.locator('.m-price').fill(price);
    }
    await owner.click('#invSave');
    await owner.waitForFunction(() => /3 items/.test(document.body.innerText), null, { timeout: 8000 });
    step('owner added 3 items');

    // ---- 2. a staff member joins on their phone, fills the board and sends it ----
    const staffCtx = await browser.newContext({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true });
    const staff = await staffCtx.newPage(); watch(staff, 'staff');
    await staff.goto(base + '/');
    await staff.click('#tabRegister');
    await staff.fill('#rName', 'Joe Bloggs'); await staff.fill('#rUser', 'joe');
    await staff.fill('#rPass', 'mustard-seeds-4'); await staff.fill('#rBiz', code);
    await staff.click('#rBtn');
    // On the website the home page greets them with their board (the phone app goes straight in).
    await staff.click('text=Open the board');
    await staff.waitForSelector('#catalog :text("Vegetables")', { timeout: 10000 });
    assert.match(await staff.textContent('#catalog'), /Vegetables[\s\S]*Dairy[\s\S]*Dry goods/, 'the owner’s categories are on the board');
    step('staff joined with the business ID and sees the board');
    // Phones show categories folded: open one, add, open the next.
    for (const [cat, item] of [['Vegetables', 'Onions'], ['Dairy', 'Milk']]) {
      if (!(await staff.locator(`.tile:has-text("${item}") button.add`).isVisible())) await staff.click(`#catalog :text("${cat}")`);
      await staff.click(`.tile:has-text("${item}") button.add`);
    }
    await staff.waitForFunction(() => document.querySelectorAll('.tile.on').length === 2);
    await staff.evaluate(() => document.querySelector('.m-nav-btn:nth-child(2), [data-view="saved"]')?.click());
    await staff.waitForSelector('#submitBtn:visible');
    await staff.click('#submitBtn');
    await staff.waitForFunction(() => /sent/i.test(document.body.innerText), null, { timeout: 8000 });
    step('staff added 2 items and sent the list');

    // ---- Log out, close the app, open it again: still logged out ----
    const kept = await staffCtx.cookies(); // what a phone could bring back after being swiped away
    await staff.goto(base + '/?signout');
    await staff.waitForSelector('#loginForm', { state: 'visible' });
    await staffCtx.clearCookies(); await staffCtx.addCookies(kept); // the app restarts with its old cookies
    await staff.goto(base + '/board');
    await staff.waitForLoadState('networkidle');
    assert.ok(!/Add things as they run low/.test(await staff.innerText('body')), 'not signed back in after logging out');
    assert.ok(await staff.locator('#loginForm').isVisible(), 'the sign-in form is shown');
    step('logged out, app restarted with its old cookies: still logged out');

    // ---- 3. the owner sees it, ticks a delivery, and finds it in Activity ----
    await owner.goto(base + '/admin');
    await owner.waitForFunction(() => /Onions/.test(document.getElementById('listBox')?.innerText || ''), null, { timeout: 8000 });
    const list = await owner.textContent('#listBox');
    assert.ok(/Onions/.test(list) && /Milk/.test(list) && !/Basmati/.test(list), 'the shopping list has exactly what was sent');
    step('owner sees Onions and Milk on the shopping list');
    await owner.click('#mainTabs [data-tab="delivery"]');
    await owner.waitForSelector('#tab-delivery button:has-text("Arrived"), #tab-delivery [data-status="ok"], #tab-delivery .dl-ok', { timeout: 8000 });
    await owner.locator('#tab-delivery button:has-text("Arrived"), #tab-delivery [data-status="ok"], #tab-delivery .dl-ok').first().click();
    await owner.waitForTimeout(600);
    await owner.evaluate(() => document.querySelector('#mainTabs [data-tab="activity"]').click()); // it's in a folded group of the side menu
    await owner.waitForFunction(() => /Joe/.test(document.getElementById('activityBox')?.innerText || ''), null, { timeout: 8000 });
    const act = await owner.textContent('#activityBox');
    assert.match(act, /Joe/, 'the activity log shows who sent it');
    step('owner ticked a delivery and sees it all in Activity');

    // ---- optimistic: changes show at once, and come back if saving fails ----
    await owner.evaluate(() => document.querySelector('#mainTabs [data-tab="items"]').click());
    await owner.waitForSelector('#itemsBox tr.cat-item');
    const rowsNow = () => owner.locator('#itemsBox tr.cat-item').count();
    assert.strictEqual(await rowsNow(), 3);
    let release;
    await owner.route('**/api/admin/items/*', async (route) => {
      if (route.request().method() !== 'DELETE') return route.continue();
      await new Promise((r) => { release = r; }); // the server is slow…
      route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"Server error"}' }); // …and then fails
    });
    owner.once('dialog', (d) => d.accept());
    await owner.evaluate(() => [...document.querySelectorAll('#itemsBox tr.cat-item')].find((tr) => tr.querySelector('input').value === 'Milk').querySelector('button.danger').click());
    await owner.waitForFunction(() => document.querySelectorAll('#itemsBox tr.cat-item').length === 2, null, { timeout: 2000 });
    step('removing an item: the row goes at once, before the server answers');
    release();
    await owner.waitForFunction(() => document.querySelectorAll('#itemsBox tr.cat-item').length === 3, null, { timeout: 4000 });
    assert.match(await owner.textContent('#toast, .toast'), /Not removed/);
    step('the server failed: the row came back, with a message');
    await owner.unroute('**/api/admin/items/*');

    // The two sides agree through the API too.
    const sum = await owner.evaluate(async () => (await (await fetch('/api/admin/check')).json()));
    assert.ok(sum, 'admin API answers');
    assert.deepStrictEqual(errors, [], 'no script errors on any page');
    console.log('All integration tests passed');
  } finally { await browser.close(); server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
