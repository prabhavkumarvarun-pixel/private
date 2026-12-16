'use strict';
// Okta sign-in test against a fake Okta server. Run with: npm test
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const b64u = (x) => Buffer.from(x).toString('base64url');

(async () => {
  // ---- fake Okta ----
  const codes = new Map(); // code -> { challenge, nonce, email, name }
  let issuer;
  const okta = http.createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, { issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', end_session_endpoint: issuer + '/logout' });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = ''; for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      if (req.headers.authorization !== 'Basic ' + Buffer.from('cid:csecret').toString('base64')) return json(401, { error: 'invalid_client' });
      const c = codes.get(f.get('code'));
      if (!c || f.get('redirect_uri') !== 'http://localhost:3000/auth/callback') return json(400, { error: 'invalid_grant' });
      if (b64u(crypto.createHash('sha256').update(f.get('code_verifier')).digest()) !== c.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE failed' });
      codes.delete(f.get('code'));
      const claims = { iss: c.iss || issuer, aud: 'cid', sub: 'u-' + c.email, email: c.email, name: c.name, nonce: c.nonce, exp: Math.floor(Date.now() / 1000) + 3600 };
      if (c.groups) claims.groups = c.groups;
      return json(200, { id_token: `${b64u('{"alg":"RS256"}')}.${b64u(JSON.stringify(claims))}.sig`, token_type: 'Bearer' });
    }
    json(404, {});
  }).listen(0, '127.0.0.1');
  await new Promise((r) => okta.once('listening', r));
  issuer = `http://127.0.0.1:${okta.address().port}`;

  Object.assign(process.env, {
    KEEP_V1_ITEMS: '1',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'supply-sso-')),
    OKTA_ISSUER: issuer, OKTA_CLIENT_ID: 'cid', OKTA_CLIENT_SECRET: 'csecret',
    ADMIN_EMAILS: 'Owner@Example.com', ADMIN_GROUPS: 'Owners', APP_URL: 'http://localhost:3000', STAFF_CODE: '1111',
  });
  const { createServer } = require('./server');
  const app = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => app.once('listening', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  const get = (p, cookie) => fetch(base + p, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  const cookieFrom = (r, name) => (r.headers.getSetCookie().find((c) => c.startsWith(name + '=')) || '').split(';')[0];

  /** Go through the Okta sign-in as this person and return the session cookie. */
  async function signIn(email, name, opts = {}) {
    const start = await get('/auth/login?returnTo=/admin');
    assert.strictEqual(start.status, 302);
    const to = new URL(start.headers.get('location'));
    assert.strictEqual(to.origin + to.pathname, issuer + '/authorize');
    assert.strictEqual(to.searchParams.get('code_challenge_method'), 'S256');
    assert.strictEqual(to.searchParams.get('redirect_uri'), 'http://localhost:3000/auth/callback');
    const code = 'code-' + Math.random();
    codes.set(code, { challenge: to.searchParams.get('code_challenge'), nonce: opts.nonce || to.searchParams.get('nonce'), email, name, iss: opts.iss, groups: opts.groups });
    const back = await get(`/auth/callback?code=${code}&state=${opts.state || to.searchParams.get('state')}`, cookieFrom(start, 'sl_oidc'));
    return { res: back, cookie: cookieFrom(back, 'sl_session') };
  }

  try {
    // Pages send you to Okta when you aren't signed in
    // (the home page is public: it has the sign-in options)
    assert.strictEqual((await get('/')).status, 200);
    let r = await get('/cb');
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.headers.get('location'), '/?next=%2Fcb');
    assert.strictEqual((await get('/admin')).status, 302);
    assert.strictEqual((await get('/style.css')).status, 200);
    r = await get('/api/catalog');
    assert.strictEqual(r.status, 401);
    assert.strictEqual((await r.json()).login, true);

    // A forged state, a wrong nonce or a wrong issuer are refused
    assert.strictEqual((await signIn('a@x.com', 'A', { state: 'forged' })).res.status, 400);
    assert.strictEqual((await signIn('a@x.com', 'A', { nonce: 'wrong' })).res.status, 400);
    assert.strictEqual((await signIn('a@x.com', 'A', { iss: 'https://evil.example' })).res.status, 400);
    // A tampered session cookie is ignored
    assert.strictEqual((await get('/api/catalog', 'sl_session=eyJ4Ijox.bad')).status, 401);

    // Staff member in the KCE group signs in and sends a list; their name comes from Okta, not the form
    const staff = await signIn('ravi@example.com', 'Ravi Kumar', { groups: ['Everyone', 'kce'] });
    assert.strictEqual(staff.res.status, 302);
    assert.strictEqual(staff.res.headers.get('location'), '/admin');
    assert.ok(staff.cookie.length > 20);
    assert.strictEqual((await get('/', staff.cookie)).status, 200);
    const me = await (await get('/api/me', staff.cookie)).json();
    assert.deepStrictEqual([me.user.email, me.user.name, me.isAdmin, me.user.restaurants], ['ravi@example.com', 'Ravi Kumar', false, ['kce']]);
    // ...and can only send lists for KCE
    assert.strictEqual((await get('/api/catalog?r=cb', staff.cookie)).status, 403);
    assert.strictEqual((await (await get('/api/config', staff.cookie)).json()).needsStaffCode, false);
    const { cfgWeek, items } = { cfgWeek: (await (await get('/api/config', staff.cookie)).json()).nextWeek, items: (await (await get('/api/catalog?r=kce', staff.cookie)).json()).items };
    const post = (p, cookie, body, type = 'application/json') => fetch(base + p, { method: 'POST', headers: { cookie, 'Content-Type': type }, body: JSON.stringify(body) });
    r = await post('/api/submit', staff.cookie, { restaurant: 'kce', employee: 'Someone Else', week: cfgWeek, items: [{ itemId: items[0].id, qty: 2 }] });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await r.json()).submission.employee, 'Ravi Kumar');
    assert.strictEqual((await post('/api/submit', staff.cookie, { restaurant: 'cb', week: cfgWeek, items: [{ itemId: items[0].id, qty: 1 }] })).status, 403);

    // In Okta groups, but none of them a restaurant: can't send lists
    const lost = await signIn('new@example.com', 'New Person', { groups: ['Everyone'] });
    r = await get('/api/catalog?r=kce', lost.cookie);
    assert.strictEqual(r.status, 403);
    assert.match((await r.json()).error, /not in a restaurant group/);
    // No groups claim at all (Okta not set up to send groups): may pick a restaurant
    const noClaim = await signIn('free@example.com', 'Free');
    assert.strictEqual((await (await get('/api/me', noClaim.cookie)).json()).user.restaurants, null);
    assert.strictEqual((await get('/api/catalog?r=cb', noClaim.cookie)).status, 200);
    // Same request as a plain form post (what a malicious site could send) is refused
    assert.strictEqual((await post('/api/submit', staff.cookie, {}, 'text/plain')).status, 415);

    // Staff can't open the owner API
    assert.strictEqual((await get('/api/admin/check', staff.cookie)).status, 403);

    // Someone in the Owners group gets the owner page too
    const manager = await signIn('manager@example.com', 'Manager', { groups: ['owners'] });
    assert.strictEqual((await (await get('/api/me', manager.cookie)).json()).isAdmin, true);
    assert.strictEqual((await get('/api/admin/check', manager.cookie)).status, 200);

    // Owner (case-insensitive email match) gets in without a PIN and sees Ravi's list
    const owner = await signIn('owner@example.com', 'Owner');
    assert.strictEqual((await (await get('/api/me', owner.cookie)).json()).isAdmin, true);
    r = await get('/api/admin/summary?r=kce&week=' + cfgWeek, owner.cookie);
    assert.strictEqual(r.status, 200);
    const sum = await r.json();
    assert.strictEqual(sum.submissions[0].employee, 'Ravi Kumar');
    assert.strictEqual(sum.rows[0].total, 2);

    // Sign out goes to Okta's sign-out and clears the session
    r = await get('/auth/logout', owner.cookie);
    assert.ok(r.headers.get('location').startsWith(issuer + '/logout?id_token_hint='));
    assert.match(r.headers.getSetCookie().join(), /sl_session=;.*Max-Age=0/);

    // returnTo can't send people to another site
    r = await get('/auth/login?returnTo=//evil.example');
    const tx = cookieFrom(r, 'sl_oidc').split('=')[1].split('.')[0];
    assert.strictEqual(JSON.parse(Buffer.from(decodeURIComponent(tx), 'base64url')).returnTo, '/');

    console.log('All SSO tests passed');
  } finally {
    app.close(); okta.close();
    fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
