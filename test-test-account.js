'use strict';
// The admin/admin test account: off unless TEST_ACCOUNT_BUSINESS_ID names a business, then only in that business.
// Each scenario runs the real server in its own process, because the setting is read at start.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

let port = 4300 + Math.floor(Math.random() * 500);
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TEST_ACCOUNT|NO_TEST_ACCOUNT|KEEP_V1|ADMIN_PIN|REQUIRE_LOGIN|STAFF_CODE|OKTA_|V1_BUSINESS_ID|PORT|DATA_DIR)/.test(k)));

/** Start the server with these settings; resolves with { base, stop, log } once it listens. */
function start(env, dataDir) {
  const p = ++port;
  const child = spawn(process.execPath, ['server.js'], { cwd: __dirname, env: { ...CLEAN, ...env, PORT: String(p), DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start:\n' + log)), 15000);
    const on = (d) => {
      log += d;
      if (log.includes('Businesses registered:')) {
        clearTimeout(t);
        resolve({ base: `http://127.0.0.1:${p}`, log: () => log, stop: () => new Promise((r) => { if (child.exitCode !== null || child.signalCode) return r(); child.once('exit', r); child.kill(); }) });
      }
    };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.once('exit', (c) => { clearTimeout(t); reject(new Error(`server exited (${c}):\n${log}`)); });
  });
}
const call = async (base, p, { method = 'GET', body, cookie } = {}) => {
  const r = await fetch(base + p, { method, redirect: 'manual', headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
  const set = (r.headers.getSetCookie?.() || [])[0];
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json, text, cookie: set && set.split(';')[0] };
};
const register = async (base, businessName, email) => {
  const r = await call(base, '/api/owner/register', { method: 'POST', body: { type: 'commercial', businessName, firstName: 'Maya', lastName: 'Rao', email, password: 'Tamarind#Curry2027' } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  return { cookie: r.cookie, id: r.body.business.id, code: r.body.business.code };
};
const adminLogin = (base) => call(base, '/api/account/login', { method: 'POST', body: { username: 'admin', password: 'admin' } });

(async () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'supply-env-'));
  let s;
  try {
    // ---- off until a business is named ----
    const prodDir = dir();
    s = await start({}, prodDir);
    const a = await register(s.base, 'Spice Garden', 'maya@example.com');
    const b = await register(s.base, 'Other Cafe', 'sam@example.com');
    assert.strictEqual((await adminLogin(s.base)).status, 401, 'no admin/admin by default');
    assert.strictEqual((await call(s.base, '/api/admin/check', { cookie: a.cookie })).body.testAccount, false);
    await s.stop();

    // ---- TEST_ACCOUNT_BUSINESS_ID (any case, with or without the dash): admin/admin joins that business only ----
    s = await start({ TEST_ACCOUNT_BUSINESS_ID: a.code.toLowerCase().replace('-', '') }, prodDir);
    assert.match(s.log(), /Test account admin\/admin is on, in Spice Garden/);
    let login = await adminLogin(s.base);
    assert.strictEqual(login.status, 200, JSON.stringify(login.body));
    const me = await call(s.base, '/api/me', { cookie: login.cookie });
    assert.deepStrictEqual(me.body.user.restaurants, [a.id], 'only that business');
    assert.strictEqual((await call(s.base, `/api/catalog?r=${b.id}`, { cookie: login.cookie })).status, 403, 'not the other business');
    const ca = await call(s.base, '/api/admin/check', { cookie: (await call(s.base, '/api/owner/login', { method: 'POST', body: { email: 'maya@example.com', password: 'Tamarind#Curry2027' } })).cookie });
    assert.strictEqual(ca.body.testAccount, true, 'its owner sees the warning');
    const cb = await call(s.base, '/api/admin/check', { cookie: (await call(s.base, '/api/owner/login', { method: 'POST', body: { email: 'sam@example.com', password: 'Tamarind#Curry2027' } })).cookie });
    assert.strictEqual(cb.body.testAccount, false, 'other owners do not');
    const oldCookie = login.cookie;
    await s.stop();

    // ---- moved to the other business: the old sign-in stops working ----
    s = await start({ TEST_ACCOUNT_BUSINESS_ID: b.code }, prodDir);
    assert.strictEqual((await call(s.base, '/api/me', { cookie: oldCookie })).body.user, null, 'signed out when it moves');
    login = await adminLogin(s.base);
    assert.deepStrictEqual((await call(s.base, '/api/me', { cookie: login.cookie })).body.user.restaurants, [b.id]);
    await s.stop();

    // ---- variable removed: off again; an unknown ID: off, with a note in the log ----
    s = await start({}, prodDir);
    assert.strictEqual((await adminLogin(s.base)).status, 401);
    await s.stop();
    s = await start({ TEST_ACCOUNT_BUSINESS_ID: 'ZZZZ-9999' }, prodDir);
    assert.match(s.log(), /no business with the ID ZZZZ-9999/);
    assert.strictEqual((await adminLogin(s.base)).status, 401);
    await s.stop();

    // ---- NO_TEST_ACCOUNT leaves it as it is ----
    s = await start({ TEST_ACCOUNT_BUSINESS_ID: a.code }, prodDir);
    await s.stop();
    s = await start({ NO_TEST_ACCOUNT: '1' }, prodDir);
    assert.strictEqual((await adminLogin(s.base)).status, 200);
    await s.stop();

    // ---- a real account called "admin" is never touched ----
    const realDir = dir();
    s = await start({}, realDir);
    const r = await register(s.base, 'Real Place', 'real@example.com');
    await s.stop();
    s = await start({ TEST_ACCOUNT_BUSINESS_ID: r.code }, realDir); // makes the account, which we then turn into a real one
    await s.stop();
    const file = path.join(realDir, 'data.json');
    const db = JSON.parse(fs.readFileSync(file, 'utf8'));
    const t = db.users.find((u) => u.username === 'admin');
    Object.assign(t, { test: undefined, name: 'Real Admin', hash: require('crypto').scryptSync('real-password-1', t.salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex') });
    delete t.test;
    fs.writeFileSync(file, JSON.stringify(db));
    s = await start({ TEST_ACCOUNT_BUSINESS_ID: r.code }, realDir);
    assert.match(s.log(), /already uses the username "admin"/);
    assert.strictEqual((await adminLogin(s.base)).status, 401);
    assert.strictEqual((await call(s.base, '/api/account/login', { method: 'POST', body: { username: 'admin', password: 'real-password-1' } })).status, 200);
    await s.stop(); s = null;

    console.log('All test account tests passed');
  } finally {
    if (s) await s.stop();
  }
})().catch((e) => { console.error(e); process.exit(1); });
