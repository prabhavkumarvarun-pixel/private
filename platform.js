'use strict';
/**
 * Sign-in for the platform page (/platform): the people who run Supply List.
 * Separate from restaurant owners and staff: its own accounts, password and cookie.
 *
 * Only emails listed in PLATFORM_ADMINS can have a platform sign-in, and taking an email off the
 * list takes its access away. Creating the sign-in, or setting a new password when it's forgotten,
 * needs the setup code the app writes in its deploy logs (only people with access to the Railway
 * project see those), so knowing someone's email isn't enough to claim it.
 */
const crypto = require('crypto');
const { passwordProblem, hashPassword } = require('./owners');

const COOKIE = 'sl_platform';
// Over HTTPS the cookie is named "__Host-…": browsers then only accept it from this exact site,
// sent over HTTPS, for the whole site (no other subdomain can set or replace it).
const cookieName = () => (secure ? '__Host-' : '') + COOKIE;
const IDLE_MINUTES = 30;
const MAX_HOURS = 12;
const ALLOWED = String(process.env.PLATFORM_ADMINS || '').split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

let getDb, saveDb, secure = false, setupCode = null;
function init({ db, save, isSecure }) { getDb = db; saveDb = save; secure = !!isSecure; }
const admins = () => (getDb().platformAdmins ||= []);
const cleanEmail = (e) => String(e ?? '').trim().toLowerCase();
const allowed = (email) => ALLOWED.includes(cleanEmail(email));
const enabled = () => ALLOWED.length > 0;

/**
 * A new one-time setup code, written to the log. A new one comes with every start and after
 * every use. Only a fingerprint of each code is kept, with the data, so a code printed by any
 * copy of the app works on every copy. Using one ends them all (and a new one is printed).
 */
const norm = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const fingerprint = (c) => crypto.createHash('sha256').update('platform-setup:' + norm(c)).digest('hex');
function newSetupCode(why = '', { replace = false } = {}) {
  if (!enabled()) { setupCode = null; return null; }
  const raw = Array.from(crypto.randomBytes(8), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  setupCode = raw.slice(0, 4) + '-' + raw.slice(4);
  const db = getDb(), week = Date.now() - 7 * 86400e3;
  const kept = replace ? [] : (Array.isArray(db.platformSetupCodes) ? db.platformSetupCodes : []).filter((x) => Date.parse(x.at) > week).slice(-9);
  db.platformSetupCodes = [...kept, { fp: fingerprint(setupCode), at: new Date().toISOString() }];
  saveDb();
  console.log(`  Platform setup code${why}: ${setupCode}  (to create your platform sign-in at /platform, or set a new password; works once)`);
  return setupCode;
}
const codeOk = (c) => norm(c).length === 8 && (getDb().platformSetupCodes || []).some((x) => x.fp === fingerprint(c));

// ---------- passwords and cookie ----------
const passwords = require('./passwords');
const signout = require('./signout');
function secret() {
  const db = getDb();
  if (!db.platformSecret) { db.platformSecret = crypto.randomBytes(32).toString('hex'); saveDb(); }
  return (process.env.SESSION_SECRET || '') + db.platformSecret;
}
const mac = (body) => crypto.createHmac('sha256', 'platform:' + secret()).update(body).digest();
function sign(obj) { const body = Buffer.from(JSON.stringify(obj)).toString('base64url'); return body + '.' + mac(body).toString('base64url'); }
function unsign(v) {
  if (typeof v !== 'string') return null;
  const [body, m] = v.split('.');
  if (!body || !m) return null;
  const got = Buffer.from(m, 'base64url'), want = mac(body);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try { const o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); return o && typeof o === 'object' ? o : null; } catch { return null; }
}
/**
 * Every sign-in cookie the browser sent, the current name first. A phone can hold an older one
 * too (from before a change of name, or from a sign-in that has since logged out): each is
 * tried in turn, so a stale one never hides the one that works.
 */
function readCookies(req) {
  const names = [...new Set([cookieName(), COOKIE])], found = names.map(() => []);
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='), k = i > 0 ? names.indexOf(part.slice(0, i).trim()) : -1;
    if (k >= 0) { try { found[k].push(decodeURIComponent(part.slice(i + 1).trim())); } catch {} }
  }
  return found.flat();
}
const readCookie = (req) => readCookies(req)[0] || null;
const nowSec = () => Date.now() / 1000;
function cookieFor(a, iat = nowSec()) {
  const now = nowSec(), max = iat + MAX_HOURS * 3600, exp = Math.min(now + IDLE_MINUTES * 60, max);
  return `${cookieName()}=${sign({ pid: a.id, v: a.tokenVersion || 0, iat, max, exp })}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, Math.round(exp - now))}${secure ? '; Secure' : ''}`;
}
// Signing out clears both names (the older one may still be there from before).
const clearCookie = () => [...new Set([cookieName(), COOKIE])].map((n) => `${n}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`);

/** { admin, s } for a signed-in platform admin, { expired: true } when the session ran out, or null. */
function session(req) {
  let expired = false;
  for (const value of readCookies(req)) {
    const s = unsign(value);
    if (!s) continue;
    if (!(s.exp > nowSec() && s.max > nowSec())) { expired = true; continue; }
    const a = admins().find((x) => x.id === s.pid);
    if (!a || !allowed(a.email) || (a.tokenVersion || 0) !== s.v || signout.ended(a, s)) continue;
    return { admin: a, s };
  }
  return expired ? { expired: true } : null;
}
/** Using the page keeps the session alive (up to MAX_HOURS). */
const refresh = (res, x) => { if (x?.admin && !res.headersSent) res.setHeader('Set-Cookie', cookieFor(x.admin, x.s.iat)); };

// ---------- slowing down guessing ----------
// Counted with the data, so every copy of the app counts the same tries (attempts.js).
let tries = null;
const counter = () => tries || (tries = require('./attempts').make(() => getDb(), () => saveDb(), 'platform:'));
const tooMany = (key, max = 8) => counter().tooMany(key, max);
const note = (key) => counter().note(key);
const pub = (a) => ({ email: a.email, name: a.name || a.email });

/**
 * POST /api/platform/login | setup | logout, GET /api/platform/session.
 * Returns true when it answered the request.
 */
async function handle(req, res, m, p, body, { send, fail, ip }) {
  if (m === 'GET' && p === '/api/platform/session') {
    const x = session(req);
    return send(res, 200, { admin: x?.admin ? pub(x.admin) : null, expired: !!x?.expired, enabled: enabled(), hasAccount: admins().some((a) => allowed(a.email)) }), true;
  }
  if (m !== 'POST') return false;
  if (p === '/api/platform/logout') {
    // Every sign-in this browser sent is over, even if it keeps its cookie.
    let ended = false;
    for (const s of readCookies(req).map(unsign)) { const a = s && admins().find((x) => x.id === s.pid); if (a && signout.end(a, s)) ended = true; }
    if (ended) saveDb();
    return send(res, 200, { ok: true }, { 'Set-Cookie': clearCookie() }), true;
  }

  if (p === '/api/platform/login') {
    const email = cleanEmail(body.email);
    if (tooMany('pl:' + ip) || tooMany('pl:' + email)) return fail(res, 429, 'Too many tries. Wait 15 minutes and try again.'), true;
    const a = admins().find((x) => x.email === email);
    const ok = (await passwords.verify(a || null, body.password)).ok && allowed(email); // same time whether or not the email exists
    if (!ok) { note('pl:' + ip); note('pl:' + email); return fail(res, 401, 'Wrong email or password'), true; }
    a.lastLoginAt = new Date().toISOString();
    saveDb();
    return send(res, 200, { admin: pub(a) }, { 'Set-Cookie': cookieFor(a) }), true;
  }

  // Create the platform sign-in, or set a new password: needs the setup code from the deploy logs.
  if (p === '/api/platform/setup') {
    if (!enabled()) return fail(res, 403, 'The platform page is off. Set PLATFORM_ADMINS in Railway first.'), true;
    if (tooMany('ps:' + ip, 6)) return fail(res, 429, 'Too many tries. Wait 15 minutes and try again.'), true;
    const email = cleanEmail(body.email);
    if (!codeOk(body.code)) { note('ps:' + ip); return fail(res, 403, 'That setup code is not right. Use the newest one in the deploy logs.'), true; }
    if (!allowed(email)) { note('ps:' + ip); return fail(res, 403, 'That email is not in PLATFORM_ADMINS.'), true; }
    const name = String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const bad = passwordProblem(body.password, { email, firstName: name });
    if (bad) return fail(res, 400, bad), true;
    if (body.confirm !== undefined && body.confirm !== body.password) return fail(res, 400, 'The two passwords are different'), true;
    const { hash } = await hashPassword(body.password);
    let a = admins().find((x) => x.email === email);
    const isNew = !a;
    if (!a) { a = { id: crypto.randomBytes(8).toString('hex'), email, createdAt: new Date().toISOString() }; admins().push(a); }
    delete a.salt;
    Object.assign(a, { hash, tokenVersion: (a.tokenVersion || 0) + (isNew ? 0 : 1), lastLoginAt: new Date().toISOString(), ...(name && { name }) });
    saveDb();
    newSetupCode(' (the last one was used)', { replace: true });
    console.log(`Platform sign-in ${isNew ? 'created' : 'password changed'} for one of the PLATFORM_ADMINS emails.`);
    return send(res, 200, { admin: pub(a), created: isNew }, { 'Set-Cookie': cookieFor(a) }), true;
  }
  return false;
}

module.exports = { ensureSecret: () => { secret(); }, COOKIE, init, handle, session, refresh, enabled, newSetupCode, allowedCount: () => ALLOWED.length, currentSetupCode: () => setupCode, IDLE_MINUTES };
