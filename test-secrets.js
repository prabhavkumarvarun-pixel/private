'use strict';
// Keys stay on the server: no page, script or API answer ever contains a secret setting, a
// signing key or a password hash, whoever asks (nobody signed in, staff, or the owner).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-secrets-'));
process.env.DATA_DIR = DIR;
const MARK = 'ZZSECRET';
process.env.SESSION_SECRET = MARK + 'session0123456789abcdef';
process.env.FCM_SERVICE_ACCOUNT = JSON.stringify({ project_id: 'demo-project', client_email: 'push@demo.iam', private_key: MARK + 'fcmkey' });
process.env.APNS_KEY = MARK + 'apnskey'; process.env.APNS_KEY_ID = 'ABCDE12345'; process.env.APNS_TEAM_ID = 'TEAM123456'; process.env.APNS_BUNDLE_ID = 'app.example';
const { createServer } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { body, cookie } = {}) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'Accept-Encoding': 'identity', ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    return { text: await r.text(), cookie: r.headers.getSetCookie()[0]?.split(';')[0], headers: [...r.headers].join('\n') };
  };
  try {
    const own = await call('/api/owner/register', { body: { type: 'commercial', businessName: 'Key Cafe', firstName: 'Kim', lastName: 'Lee', email: 'kim@example.com', password: 'Cardamom#Pod2027' } });
    const biz = JSON.parse(own.text).business;
    const staff = await call('/api/account/register', { body: { username: 'sam', name: 'Sam Doe', password: 'mustard-seeds-4', businessId: biz.code } });
    await call('/api/push/key'); // makes the notification signing keys
    // What must never be sent: the settings above, and these from the saved data.
    const data = JSON.parse(fs.readFileSync(path.join(DIR, 'data.json'), 'utf8'));
    const never = [MARK, data.vapid.privateKey, ...data.owners.map((o) => o.hash), ...data.users.map((u) => u.hash)].filter(Boolean);
    assert.ok(never.length >= 4);

    const pages = ['/', '/' + biz.id, '/admin', '/platform', '/sw.js', '/theme.js', '/appnav.js', '/native.js', '/activity-text.js', '/style.css', '/home.css', '/manifest.webmanifest'];
    const gets = ['/api/config', '/api/me', '/api/home', '/api/restaurants', '/api/catalog?r=' + biz.id, '/api/board?r=' + biz.id, '/api/my-lists?r=' + biz.id, '/api/suppliers',
      '/api/push/key', '/api/owner/me', '/api/account/me', '/api/admin/about', '/api/admin/accounts', '/api/admin/activity?r=' + biz.id, '/api/admin/items', '/api/admin/order-days',
      '/api/admin/summary?r=' + biz.id, '/api/admin/spend', '/api/admin/weeks', '/api/admin/report', '/api/admin/check', '/api/platform/overview', '/healthz', '/api/nope'];
    let checked = 0;
    for (const cookie of [undefined, staff.cookie, own.cookie]) {
      for (const p of [...pages, ...gets]) {
        const r = await call(p, { cookie });
        for (const s of never) assert.ok(!r.text.includes(s) && !r.headers.includes(s), `${p} (${cookie ? cookie.split('=')[0] : 'signed out'}) gives away a secret`);
        assert.ok(!/"(hash|salt|privateKey|private_key)"\s*:/.test(r.text), `${p} has a secret-looking field`);
        checked++;
      }
    }
    // Errors don't leak internals (no stack traces, no file paths).
    const bad = await call('/api/board', { body: '{not json', cookie: staff.cookie });
    assert.ok(!/\bat \w+ \(|node_modules|\/home\/|\/app\//.test(bad.text), 'no stack trace in an error');
    console.log(`All secret tests passed (${checked} answers checked)`);
  } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
