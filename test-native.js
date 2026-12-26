'use strict';
// The phone app's extras: notifications through Google (Android) and Apple (iPhone), and receipt photos.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = (process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-native-')));
for (const k of ['REQUIRE_LOGIN', 'STAFF_CODE', 'KEEP_V1', 'ADMIN_PIN', 'V1_BUSINESS_ID', 'DATABASE_URL', 'PLATFORM_ADMINS', 'TEST_ACCOUNT_BUSINESS_ID', 'APNS_KEY', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_BUNDLE_ID']) delete process.env[k];
process.env.NO_TEST_ACCOUNT = '1';
// A made-up Firebase project; Google's servers are played by the fetch below.
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.FCM_SERVICE_ACCOUNT = JSON.stringify({ project_id: 'supply-test', client_email: 'push@supply-test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
const google = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u === 'https://oauth2.googleapis.com/token') {
    const jwt = new URLSearchParams(opts.body).get('assertion');
    const [h, p, s] = jwt.split('.');
    assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url')), 'signed with the service account key');
    assert.strictEqual(JSON.parse(Buffer.from(p, 'base64url')).scope, 'https://www.googleapis.com/auth/firebase.messaging');
    google.push({ kind: 'token' });
    return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }), { status: 200 });
  }
  if (u.startsWith('https://fcm.googleapis.com/')) {
    assert.strictEqual(u, 'https://fcm.googleapis.com/v1/projects/supply-test/messages:send');
    assert.strictEqual(opts.headers.Authorization, 'Bearer ya29.test');
    const msg = JSON.parse(opts.body).message;
    google.push({ kind: 'send', msg });
    if (msg.token.startsWith('gone')) return new Response(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 });
    return new Response(JSON.stringify({ name: 'projects/supply-test/messages/1' }), { status: 200 });
  }
  return realFetch(url, opts);
};
const { createServer } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let ip = 0;
  const call = async (p, { method = 'GET', body, cookie } = {}) => {
    const r = await realFetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.7.0.${++ip % 250}`, ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = (r.headers.getSetCookie?.() || [])[0];
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, body: json, cookie: set && set.split(';')[0] };
  };
  try {
    let r = await call('/api/owner/register', { method: 'POST', body: { type: 'commercial', businessName: 'Curry Leaf', firstName: 'Asha', lastName: 'Nair', email: 'asha@example.com', password: 'Cardamom#Pod2027' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const oc = r.cookie, rid = r.body.business.id, code = r.body.business.code;
    r = await call('/api/account/register', { method: 'POST', body: { username: 'joe', name: 'Joe', password: 'mustard-seeds-4', businessId: code } });
    const sc = r.cookie;

    // ---- notifications in the app ----
    const native = (body) => call('/api/push/native', { method: 'POST', cookie: sc, body: { restaurant: rid, ...body } });
    assert.strictEqual((await native({ platform: 'android', token: 'short' })).status, 400, 'a token that is too short');
    assert.strictEqual((await native({ platform: 'ios', token: 'not-hex-at-all-' + 'x'.repeat(60) })).status, 400, 'iPhone tokens are hex');
    assert.strictEqual((await native({ platform: 'windows', token: 'a'.repeat(64) })).status, 400, 'unknown platform');
    assert.strictEqual((await call('/api/push/native', { method: 'POST', body: { restaurant: rid, platform: 'android', token: 'x'.repeat(40) } })).status, 401, 'staff only');
    const tok = 'fcm-token:' + 'a'.repeat(140);
    r = await native({ platform: 'android', token: tok });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.ready, true, 'Android notifications are set up (FCM_SERVICE_ACCOUNT)');
    assert.strictEqual((await native({ platform: 'android', token: tok })).status, 200, 'again: no duplicate');
    r = await native({ platform: 'ios', token: 'ab'.repeat(32) });
    assert.strictEqual(r.body.ready, false, 'iPhone: not set up (no APNS_* variables)');
    await native({ platform: 'android', token: 'gone-' + 'b'.repeat(60) });

    // The owner sends a test reminder: Android phones get it from Google, the iPhone can't yet.
    // Sent in the background (a job): answered at once, and the page follows the job.
    const remind = async () => {
      const a = await call('/api/admin/reminders/test', { method: 'POST', cookie: oc, body: { restaurant: rid } });
      assert.strictEqual(a.status, 202, JSON.stringify(a.body));
      let j = a.body.job;
      for (let i = 0; i < 200 && !['done', 'failed'].includes(j.status); i++) { await new Promise((res) => setTimeout(res, 25)); j = (await call('/api/jobs/' + j.id, { cookie: oc })).body.job; }
      assert.strictEqual(j.status, 'done', JSON.stringify(j));
      assert.strictEqual((await call('/api/jobs/' + j.id)).status, 404, 'a stranger can\'t see it');
      return { status: 200, body: j.result };
    };
    r = await remind();
    assert.deepStrictEqual([r.body.phones, r.body.sent, r.body.failed], [3, 1, 2]);
    const sends = google.filter((g) => g.kind === 'send');
    assert.strictEqual(sends.length, 2);
    const m = sends.find((g) => g.msg.token === tok).msg;
    assert.match(m.notification.title, /add what's running low|order goes out/i);
    assert.strictEqual(m.data.url, '/' + rid, 'tapping it opens the business board');
    assert.strictEqual(google.filter((g) => g.kind === 'token').length, 1, 'one Google sign-in, reused');
    r = await remind();
    assert.strictEqual(r.body.phones, 2, 'the phone that no longer has the app is forgotten; the iPhone is kept for when Apple is set up');
    assert.strictEqual(google.filter((g) => g.kind === 'token').length, 1, 'still the same Google sign-in');
    // Turning it off on the phone
    assert.strictEqual((await call('/api/push/unsubscribe', { method: 'POST', body: { token: tok } })).status, 200);
    r = await remind();
    assert.strictEqual(r.body.phones, 1);
    assert.strictEqual((await call('/api/push/unsubscribe', { method: 'POST', body: {} })).status, 200, 'an empty request removes nothing');
    assert.strictEqual((await remind()).body.phones, 1);

    // ---- receipt photos ----
    const week = (await call(`/api/config?r=${rid}`, { cookie: sc })).body.nextWeek;
    const jpeg = (n) => { const b = Buffer.alloc(n, 7); b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; return 'data:image/jpeg;base64,' + b.toString('base64'); };
    const add = (body, cookie = oc) => call('/api/admin/receipts', { method: 'POST', cookie, body: { restaurant: rid, week, image: jpeg(5000), thumb: jpeg(500), ...body } });
    assert.strictEqual((await add({}, sc)).status, 401, 'owners only');
    assert.match((await add({ image: 'data:text/html;base64,PGI+' })).body.error, /not a photo/);
    assert.match((await add({ image: jpeg(1.6 * 1024 * 1024) })).body.error, /too large/);
    assert.match((await add({ thumb: 'x' })).body.error, /preview/);
    assert.strictEqual((await add({ week: 'not-a-week' })).status, 400); assert.strictEqual((await add({ week: '2026-12-23' })).status, 400);
    r = await add({});
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const rec = r.body.receipt;
    assert.ok(rec.id && rec.by === 'Asha Nair' && rec.thumbUrl === `/api/admin/receipts/${rec.id}/thumb` && !('thumb' in rec) && !('image' in rec));
    r = await call(`/api/admin/receipts?r=${rid}&week=${week}`, { cookie: oc });
    assert.deepStrictEqual(r.body.receipts.map((x) => x.id), [rec.id]);
    const photo = await realFetch(`${base}/api/admin/receipts/${rec.id}/photo`, { headers: { cookie: oc } });
    assert.strictEqual(photo.headers.get('content-type'), 'image/jpeg');
    assert.deepStrictEqual(Buffer.from(await photo.arrayBuffer()), Buffer.from(jpeg(5000).split(',')[1], 'base64'), 'the photo comes back as it was sent');
    const th = await realFetch(`${base}${rec.thumbUrl}`, { headers: { cookie: oc } });
    assert.strictEqual(th.status, 200); assert.strictEqual(th.headers.get('content-type'), 'image/jpeg');
    assert.match(th.headers.get('cache-control'), /private.*max-age/, 'the preview is cached on the phone, privately');
    assert.ok((await th.arrayBuffer()).byteLength > 0, 'the preview comes back as an image');
    assert.ok(fs.existsSync(path.join(DATA_DIR, 'receipts', rec.id + '.img')), 'kept as a file, outside data.json');
    assert.ok(!fs.readFileSync(path.join(DATA_DIR, 'data.json'), 'utf8').includes(Buffer.alloc(5000, 7).toString('base64')), 'the photo is not in data.json');
    // Another business can't see it
    r = await call('/api/owner/register', { method: 'POST', body: { type: 'commercial', businessName: 'Other Place', firstName: 'Ben', lastName: 'Lee', email: 'ben@example.com', password: 'Fennel#Seed2027' } });
    const other = r.cookie;
    assert.strictEqual((await call(`/api/admin/receipts/${rec.id}/photo`, { cookie: other })).status, 404);
    assert.strictEqual((await call(`/api/admin/receipts/${rec.id}/thumb`, { cookie: other })).status, 404, 'nor its preview');
    assert.ok([400, 403].includes((await call(`/api/admin/receipts?r=${rid}&week=${week}`, { cookie: other })).status), "another business cannot list them");
    assert.strictEqual((await call(`/api/admin/receipts/${rec.id}`, { method: 'DELETE', cookie: other })).status, 404);
    // The activity log, then removing it
    const acts = (await call('/api/admin/activity', { cookie: oc })).body.activity || (await call('/api/admin/activity', { cookie: oc })).body.entries || [];
    assert.ok(JSON.stringify(acts).includes('receipt-added'), 'adding a photo is in the activity log');
    assert.strictEqual((await call(`/api/admin/receipts/${rec.id}`, { method: 'DELETE', cookie: oc })).status, 200);
    assert.deepStrictEqual((await call(`/api/admin/receipts?r=${rid}&week=${week}`, { cookie: oc })).body.receipts, []);
    assert.ok(!fs.existsSync(path.join(DATA_DIR, 'receipts', rec.id + '.img')), 'the file is gone too');
    assert.strictEqual((await call(`/api/admin/receipts/${rec.id}/photo`, { cookie: oc })).status, 404);

    console.log('All phone app tests passed');
  } catch (e) {
    console.error(e); process.exitCode = 1;
  } finally { server.close(); setTimeout(() => process.exit(process.exitCode || 0), 50); }
})();
