'use strict';
// Email verification: owners and staff confirm their email before the business or account is made.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-verify-'));
process.env.DATA_DIR = DATA_DIR;
process.env.EMAIL_PROVIDER = 'memory';
process.env.APP_URL = 'https://supply.example.com';
for (const k of ['REQUIRE_LOGIN', 'STAFF_CODE', 'KEEP_V1', 'ADMIN_PIN', 'V1_BUSINESS_ID', 'TEST_ACCOUNT_BUSINESS_ID', 'RESEND_API_KEY', 'VERIFY_RESEND_SECONDS']) delete process.env[k];
const { createServer } = require('./server');
const { outbox } = require('./mailer');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let ip = 1;
  const call = async (p, { method = 'GET', body, cookie, from } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': from || `10.0.0.${ip}`, ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = (r.headers.getSetCookie?.() || [])[0];
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, body: json, cookie: set && set.split(';')[0] };
  };
  const saved = () => JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'data.json'), 'utf8'));
  const last = (to) => [...outbox].reverse().find((m) => m.to === to);
  const codeIn = (m) => m.text.match(/^\s+(\d{6})$/m)[1];
  const linkIn = (m) => m.text.match(/https:\/\/supply\.example\.com\/verify\?t=([\w-]+)/)[1];
  const owner = { type: 'commercial', businessName: 'Tom & Jerry <Diner>', firstName: 'Maya', lastName: 'Rao', email: 'Maya@Example.com', password: 'Tamarind#Curry2027' };
  try {
    // ---- an owner registers: nothing is made yet, an email goes out ----
    let r = await call('/api/owner/register', { method: 'POST', body: owner });
    assert.strictEqual(r.status, 202, JSON.stringify(r.body));
    assert.ok(!r.cookie, 'not signed in yet');
    const v = r.body.verify;
    assert.match(v.id, /^[0-9a-f]{24}$/);
    assert.deepStrictEqual([v.email, v.minutes, v.resendIn > 50], ['maya@example.com', 30, true]);
    let db = saved();
    assert.strictEqual((db.owners || []).length, 0); assert.strictEqual((db.businesses || []).length, 0);
    assert.strictEqual(db.pendingSignups.length, 1);
    const p0 = db.pendingSignups[0];
    assert.ok(!JSON.stringify(p0).includes('Tamarind#Curry2027'), 'no plain password kept');
    assert.ok(p0.payload.hash && p0.payload.salt);
    let mail = last('maya@example.com');
    assert.ok(mail, 'email sent');
    const code = codeIn(mail);
    assert.match(mail.subject, new RegExp(`^${code} is your Supply List code`));
    assert.ok(!JSON.stringify(p0).includes(code), 'the code is kept only as a hash');
    assert.match(mail.text, /register Tom & Jerry <Diner> on Supply List/);
    assert.match(mail.html, /Tom &amp; Jerry &lt;Diner&gt;/, 'names are escaped in the email');
    assert.ok(!mail.html.includes('<Diner>'));
    assert.match(mail.html, /href="https:\/\/supply\.example\.com\/verify\?t=/, 'links use APP_URL, never the request');

    // Wrong codes count down; the right one makes the business and signs in.
    r = await call('/api/verify/code', { method: 'POST', body: { id: v.id, code: code === '000000' ? '111111' : '000000' } });
    assert.deepStrictEqual([r.status, r.body.error], [400, "That code isn't right. 4 tries left."]);
    assert.strictEqual((await call('/api/verify/code', { method: 'POST', body: { id: v.id, code: '12' } })).status, 400);
    r = await call('/api/verify/code', { method: 'POST', body: { id: v.id, code: code === '000000' ? '111111' : '000000' } });
    assert.strictEqual(r.body.error, "That code isn't right. 4 tries left.", 'the same wrong code twice counts once');
    assert.strictEqual((await call('/api/verify/code', { method: 'POST', body: { id: 'nope', code } })).status, 410);
    r = await call('/api/verify/code', { method: 'POST', body: { id: v.id, code: ` ${code.slice(0, 3)} ${code.slice(3)} ` } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.kind, r.body.redirect, r.body.business.name], ['owner', '/admin#registered', 'Tom & Jerry <Diner>']);
    assert.match(r.body.business.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.ok(r.cookie?.startsWith('sl_owner='), 'signed in');
    const ownerCookie = r.cookie, bizCode = r.body.business.code, bizId = r.body.business.id;
    assert.strictEqual((await call('/api/owner/me', { cookie: ownerCookie })).body.owner.email, 'maya@example.com');
    db = saved();
    assert.ok(db.owners[0].emailVerifiedAt);
    assert.strictEqual(db.pendingSignups.length, 0);
    assert.strictEqual((await call('/api/verify/code', { method: 'POST', body: { id: v.id, code } })).status, 410, 'a code works once');
    assert.strictEqual((await call('/api/owner/register', { method: 'POST', body: owner })).status, 409, 'the email is taken now');

    // ---- the link instead of the code (confirmed on the /verify page) ----
    ip++;
    r = await call('/api/owner/register', { method: 'POST', body: { ...owner, businessName: 'Second Place', email: 'sam@example.com' } });
    assert.strictEqual(r.status, 202);
    const token = linkIn(last('sam@example.com'));
    const page = await fetch(`${base}/verify?t=${token}`);
    assert.strictEqual(page.status, 200);
    const html = await page.text();
    assert.match(html, /Confirm my email/);
    assert.strictEqual(saved().owners.length, 1, 'opening the link alone makes nothing (email scanners open links)');
    assert.strictEqual((await call('/api/verify/link', { method: 'POST', body: { token: token + 'x' } })).status, 410);
    r = await call('/api/verify/link', { method: 'POST', body: { token } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.redirect, '/admin#registered');
    assert.ok(r.cookie?.startsWith('sl_owner='));
    assert.strictEqual((await call('/api/verify/link', { method: 'POST', body: { token } })).status, 410, 'a link works once');

    // ---- resending: a wait between emails, then a new code (the old one stops working) ----
    ip++;
    r = await call('/api/owner/register', { method: 'POST', body: { ...owner, businessName: 'Third Place', email: 'kim@example.com' } });
    const v3 = r.body.verify;
    const firstCode = codeIn(last('kim@example.com'));
    r = await call('/api/verify/resend', { method: 'POST', body: { id: v3.id } });
    assert.strictEqual(r.status, 429); assert.match(r.body.error, /Wait \d+ seconds/);
    assert.strictEqual((await call('/api/verify/resend', { method: 'POST', body: { id: 'nope' } })).status, 410);
    // Registering again with the same email replaces the earlier sign-up.
    r = await call('/api/owner/register', { method: 'POST', body: { ...owner, businessName: 'Third Place', email: 'kim@example.com' } });
    assert.strictEqual(r.status, 202);
    const newCode = codeIn(last('kim@example.com'));
    assert.strictEqual((await call('/api/verify/code', { method: 'POST', body: { id: v3.id, code: firstCode } })).status, 410, 'the earlier sign-up is gone');
    assert.strictEqual(saved().pendingSignups.filter((x) => x.email === 'kim@example.com').length, 1);
    // Five wrong codes: start again.
    const v4 = r.body.verify;
    const wrong = ['100001', '100002', '100003', '100004', '100005', '100006'].filter((c) => c !== newCode).slice(0, 5);
    for (let i = 0; i < 4; i++) assert.strictEqual((await call('/api/verify/code', { method: 'POST', body: { id: v4.id, code: wrong[i] } })).status, 400);
    r = await call('/api/verify/code', { method: 'POST', body: { id: v4.id, code: wrong[4] } });
    assert.deepStrictEqual([r.status, r.body.error], [429, 'Too many wrong codes. Please register again.']);
    assert.strictEqual((await call('/api/verify/code', { method: 'POST', body: { id: v4.id, code: newCode } })).status, 410, 'even the right code is too late');

    // No more than 6 emails an hour to one address (someone else's inbox can't be flooded).
    let limited = null;
    for (let i = 0; i < 8 && !limited; i++) {
      ip++;
      r = await call('/api/owner/register', { method: 'POST', body: { ...owner, businessName: 'Spam ' + i, email: 'victim@example.com' } });
      if (r.status === 429) limited = r; else if (r.status !== 202) console.log('spam', i, r.status, r.body);
    }
    assert.ok(limited, 'stopped'); assert.match(limited.body.error, /Too many emails to that address/);
    assert.ok(outbox.filter((m) => m.to === 'victim@example.com').length <= 6);

    // ---- staff: an email is needed, then confirmed the same way ----
    const staff = { businessId: bizCode, name: 'Ravi Kumar', username: 'ravi', password: 'curry-leaves-9' };
    ip++;
    r = await call('/api/account/register', { method: 'POST', body: staff });
    assert.deepStrictEqual([r.status, r.body.error], [400, 'Enter a valid email address']);
    r = await call('/api/account/register', { method: 'POST', body: { ...staff, email: 'not-an-email' } });
    assert.strictEqual(r.status, 400);
    r = await call('/api/account/register', { method: 'POST', body: { ...staff, email: 'Ravi@Example.com' } });
    assert.strictEqual(r.status, 202, JSON.stringify(r.body));
    assert.ok(!r.cookie);
    assert.ok(!(saved().users || []).some((u) => u.username === 'ravi'), 'no account yet');
    mail = last('ravi@example.com');
    assert.match(mail.text, /^Hi Ravi,/);
    assert.match(mail.text, /create your Supply List account for Tom & Jerry <Diner>/);
    const sv = r.body.verify;
    r = await call('/api/verify/code', { method: 'POST', body: { id: sv.id, code: codeIn(mail) } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.kind, r.body.redirect, r.body.user.username, r.body.user.email], ['staff', '/', 'ravi', 'ravi@example.com']);
    assert.ok(r.cookie?.startsWith('sl_acct='));
    const me = await call('/api/me', { cookie: r.cookie });
    assert.deepStrictEqual(me.body.user.restaurants, [bizId], 'in the business');
    const u = saved().users.find((x) => x.username === 'ravi');
    assert.ok(u.emailVerifiedAt); assert.strictEqual(u.email, 'ravi@example.com');
    // The owner sees the email on the staff list.
    const list = await call('/api/admin/accounts', { cookie: ownerCookie });
    assert.ok(JSON.stringify(list.body).includes('ravi@example.com'), JSON.stringify(list.body));
    // Taken email or username.
    ip++;
    assert.strictEqual((await call('/api/account/register', { method: 'POST', body: { ...staff, username: 'ravi2', email: 'ravi@example.com' } })).status, 409);
    assert.strictEqual((await call('/api/account/register', { method: 'POST', body: { ...staff, email: 'other@example.com' } })).status, 409);
    // Someone takes the username between registering and confirming.
    ip++;
    r = await call('/api/account/register', { method: 'POST', body: { ...staff, username: 'asha', email: 'asha1@example.com' } });
    const a1 = r.body.verify, a1code = codeIn(last('asha1@example.com'));
    r = await call('/api/account/register', { method: 'POST', body: { ...staff, username: 'asha', email: 'asha2@example.com' } });
    assert.strictEqual((await call('/api/verify/code', { method: 'POST', body: { id: r.body.verify.id, code: codeIn(last('asha2@example.com')) } })).status, 200);
    r = await call('/api/verify/code', { method: 'POST', body: { id: a1.id, code: a1code } });
    assert.deepStrictEqual([r.status, /took that username/.test(r.body.error)], [409, true]);

    // Signing in afterwards works as before (by username).
    assert.strictEqual((await call('/api/account/login', { method: 'POST', body: { username: 'ravi', password: 'curry-leaves-9' } })).status, 200);
    assert.strictEqual((await call('/api/owner/login', { method: 'POST', body: { email: 'maya@example.com', password: 'Tamarind#Curry2027' } })).status, 200);

    console.log('All email verification tests passed');
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
