'use strict';
/**
 * Okta single sign-on (OpenID Connect, authorization code flow with PKCE).
 *
 * Turned on when OKTA_ISSUER, OKTA_CLIENT_ID and OKTA_CLIENT_SECRET are set.
 *   OKTA_ISSUER         e.g. https://integrator-1234567.okta.com
 *                       (or .../oauth2/default for the default authorization server)
 *   OKTA_CLIENT_ID      from the Okta app integration
 *   OKTA_CLIENT_SECRET  from the Okta app integration
 *   OKTA_PROTECT        "all" (default): staff and owner pages need Okta sign-in
 *                       "admin": only the owner page needs Okta sign-in
 *   ADMIN_EMAILS        comma-separated Okta emails allowed on the owner page.
 *                       When set, the owner page uses Okta instead of the PIN.
 *   APP_URL             public address of the app; defaults to Railway's domain
 *   SESSION_SECRET      key that signs session cookies (derived from the client
 *                       secret when not set)
 *
 * The ID token comes straight from Okta's token endpoint over TLS, which the
 * OpenID Connect spec (Core 3.1.3.7) accepts in place of checking its
 * signature; issuer, audience, expiry and nonce are still checked.
 */
const crypto = require('crypto');

const env = process.env;
const ISSUER = (env.OKTA_ISSUER || '').trim().replace(/\/+$/, '');
const CLIENT_ID = (env.OKTA_CLIENT_ID || '').trim();
const CLIENT_SECRET = (env.OKTA_CLIENT_SECRET || '').trim();
const enabled = !!(ISSUER && CLIENT_ID && CLIENT_SECRET);
const PROTECT = (env.OKTA_PROTECT || 'all').trim().toLowerCase() === 'admin' ? 'admin' : 'all';
const ADMIN_EMAILS = (env.ADMIN_EMAILS || '').split(/[,\s;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
const APP_URL = (env.APP_URL || (env.RAILWAY_PUBLIC_DOMAIN ? 'https://' + env.RAILWAY_PUBLIC_DOMAIN : `http://localhost:${env.PORT || 3000}`)).replace(/\/+$/, '');
const REDIRECT_URI = APP_URL + '/auth/callback';
const SECURE = APP_URL.startsWith('https://');
const SECRET = env.SESSION_SECRET || crypto.createHmac('sha256', 'supply-list-session').update(CLIENT_SECRET || 'off').digest('hex');
const SESSION_HOURS = 12;
const SESSION_COOKIE = 'sl_session';
const TX_COOKIE = 'sl_oidc';

if (enabled && !/^https:\/\//.test(ISSUER) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(ISSUER)) {
  throw new Error('OKTA_ISSUER must start with https://');
}

// ---------- signed cookies ----------
const b64u = (buf) => Buffer.from(buf).toString('base64url');
function sign(obj) {
  const body = b64u(JSON.stringify(obj));
  return body + '.' + crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
}
function unsign(value) {
  if (typeof value !== 'string') return null;
  const [body, mac] = value.split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', SECRET).update(body).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const obj = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return obj.exp && obj.exp > Date.now() / 1000 ? obj : null;
  } catch { return null; }
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function cookie(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE ? '; Secure' : ''}`;
}

// ---------- Okta metadata ----------
let metaPromise = null;
function metadata() {
  if (!metaPromise) {
    metaPromise = fetch(ISSUER + '/.well-known/openid-configuration')
      .then((r) => { if (!r.ok) throw new Error('Okta discovery failed: HTTP ' + r.status); return r.json(); })
      .then((m) => { if (m.issuer !== ISSUER) throw new Error(`Okta issuer mismatch: got ${m.issuer}, expected ${ISSUER}`); return m; })
      .catch((e) => { metaPromise = null; throw e; });
  }
  return metaPromise;
}

// ---------- session ----------
function getUser(req) {
  if (!enabled) return null;
  const s = unsign(parseCookies(req)[SESSION_COOKIE]);
  return s ? { email: s.email, name: s.name, sub: s.sub } : null;
}
const usesOktaForAdmin = () => enabled && ADMIN_EMAILS.length > 0;
const isAdminUser = (user) => !!user && ADMIN_EMAILS.includes(String(user.email || '').toLowerCase());
/** Does this page/API need an Okta sign-in? */
const staffNeedsLogin = () => enabled && PROTECT === 'all';
const adminNeedsLogin = () => enabled;

function safeReturnTo(p) {
  return typeof p === 'string' && /^\/(?![/\\])/.test(p) && p.length < 300 ? p : '/';
}
function redirect(res, location, cookies = []) {
  res.writeHead(302, { Location: location, 'Set-Cookie': cookies, 'Cache-Control': 'no-store' });
  res.end();
}
function errorPage(res, status, message) {
  const esc = String(message).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign-in problem</title><link rel="stylesheet" href="/style.css"><main><div class="card"><h2>Sign-in problem</h2><p>${esc}</p><p><a href="/auth/login">Try again</a></p></div></main>`);
}

// ---------- routes: /auth/login, /auth/callback, /auth/logout ----------
async function handle(req, res, url) {
  if (!enabled) return errorPage(res, 404, 'Single sign-on is not set up.');
  const meta = await metadata();

  if (url.pathname === '/auth/login') {
    const verifier = b64u(crypto.randomBytes(32));
    const tx = { state: b64u(crypto.randomBytes(16)), nonce: b64u(crypto.randomBytes(16)), verifier, returnTo: safeReturnTo(url.searchParams.get('returnTo')), exp: Math.floor(Date.now() / 1000) + 600 };
    const q = new URLSearchParams({
      client_id: CLIENT_ID, response_type: 'code', scope: 'openid profile email', redirect_uri: REDIRECT_URI,
      state: tx.state, nonce: tx.nonce, code_challenge: b64u(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
    });
    return redirect(res, meta.authorization_endpoint + '?' + q, [cookie(TX_COOKIE, sign(tx), 600)]);
  }

  if (url.pathname === '/auth/callback') {
    const clearTx = cookie(TX_COOKIE, '', 0);
    const tx = unsign(parseCookies(req)[TX_COOKIE]);
    if (url.searchParams.get('error')) {
      res.setHeader('Set-Cookie', clearTx);
      return errorPage(res, 403, `Okta said: ${url.searchParams.get('error_description') || url.searchParams.get('error')}. If you weren't given access to this app, ask the owner to assign it to you in Okta.`);
    }
    const code = url.searchParams.get('code');
    if (!tx || !code || url.searchParams.get('state') !== tx.state) {
      res.setHeader('Set-Cookie', clearTx);
      return errorPage(res, 400, 'Your sign-in took too long or was started in another window. Please try again.');
    }
    const r = await fetch(meta.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(CLIENT_SECRET)}`).toString('base64') },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: tx.verifier }),
    });
    const tokens = await r.json().catch(() => ({}));
    if (!r.ok || !tokens.id_token) {
      console.error('Okta token exchange failed', r.status, tokens.error, tokens.error_description);
      res.setHeader('Set-Cookie', clearTx);
      return errorPage(res, 502, 'Could not finish signing in with Okta' + (tokens.error_description ? `: ${tokens.error_description}` : '.'));
    }
    let claims;
    try { claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString('utf8')); } catch { claims = {}; }
    const now = Date.now() / 1000;
    const audOk = Array.isArray(claims.aud) ? claims.aud.includes(CLIENT_ID) : claims.aud === CLIENT_ID;
    if (claims.iss !== meta.issuer || !audOk || !(claims.exp > now - 60) || claims.nonce !== tx.nonce || !claims.sub) {
      res.setHeader('Set-Cookie', clearTx);
      return errorPage(res, 400, 'Okta returned a sign-in we could not verify. Please try again.');
    }
    const email = String(claims.email || claims.preferred_username || '').toLowerCase();
    const name = String(claims.name || [claims.given_name, claims.family_name].filter(Boolean).join(' ') || email.split('@')[0] || 'Staff').slice(0, 60);
    const session = sign({ sub: claims.sub, email, name, idt: tokens.id_token, exp: Math.floor(now) + SESSION_HOURS * 3600 });
    if (session.length > 3800) console.warn('Session cookie is large:', session.length);
    return redirect(res, tx.returnTo, [clearTx, cookie(SESSION_COOKIE, session, SESSION_HOURS * 3600)]);
  }

  if (url.pathname === '/auth/logout') {
    const s = unsign(parseCookies(req)[SESSION_COOKIE]);
    const clear = cookie(SESSION_COOKIE, '', 0);
    if (s?.idt && meta.end_session_endpoint) {
      const q = new URLSearchParams({ id_token_hint: s.idt, post_logout_redirect_uri: APP_URL + '/signed-out.html' });
      return redirect(res, meta.end_session_endpoint + '?' + q, [clear]);
    }
    return redirect(res, '/signed-out.html', [clear]);
  }
  return errorPage(res, 404, 'Not found');
}

module.exports = { enabled, PROTECT, ADMIN_EMAILS, APP_URL, REDIRECT_URI, getUser, isAdminUser, usesOktaForAdmin, staffNeedsLogin, adminNeedsLogin, handle };
