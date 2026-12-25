'use strict';
/**
 * Owners and their businesses (version 2).
 *
 * The admin console starts here: a new owner picks "Commercial" (or "Household", coming
 * later), registers the business with their name, email and a password, and gets a
 * business ID. Staff use that ID to create their accounts, which ties them to the business.
 *
 * Each business is also a "restaurant" record internally (one board, its lists, spend,
 * settings), so every feature keeps working, scoped to that business.
 *
 * Passwords: Argon2id hash (passwords.js), never stored or logged in plain text.
 * Sign-in: an HttpOnly cookie, signed (HMAC), that runs out after ADMIN_IDLE_MINUTES
 * without use and after SESSION_MAX_DAYS at the latest. Changing the password signs
 * the owner out everywhere (token version).
 */
const crypto = require('crypto');

const COOKIE = 'sl_owner';
// Over HTTPS the cookie is named "__Host-…": browsers then only accept it from this exact site,
// sent over HTTPS, for the whole site (no other subdomain can set or replace it).
const cookieName = () => (secure ? '__Host-' : '') + COOKIE;
// Business IDs: 8 characters shown as XXXX-XXXX, without look-alikes (0/O, 1/I/L).
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[a-z]{2,}$/i;
const NAME_RE = /^[\p{L}][\p{L}\p{M}' .-]{0,39}$/u;
const COMMON = ['password', 'qwerty', 'letmein', 'welcome', 'admin', 'iloveyou', 'monkey', 'dragon', 'football', 'baseball',
  'sunshine', 'princess', 'abc123', '123456', '654321', '111111', 'passw0rd', 'master', 'shadow', 'trustno1', 'restaurant', 'kitchen', 'business'];

let getDb = () => ({});
let saveDb = () => {};
let secure = false;
let idleMinutes = 30, maxDays = 7;
function init({ db, save, isSecure, idle, max }) { getDb = db; saveDb = save; secure = !!isSecure; idleMinutes = idle || idleMinutes; maxDays = max || maxDays; }

const owners = () => (getDb().owners ||= []);
const businesses = () => (getDb().businesses ||= []);
const cleanEmail = (e) => String(e ?? '').trim().toLowerCase();
const cleanName = (n) => String(n ?? '').replace(/\s+/g, ' ').trim();

// ---------- password policy ----------
/** The rules, in the order the form shows them. Each: [id, label, test(password, ctx)]. */
const RULES = [
  ['length', 'At least 12 characters', (p) => p.length >= 12],
  ['lower', 'A lowercase letter (a–z)', (p) => /[a-z]/.test(p)],
  ['upper', 'An uppercase letter (A–Z)', (p) => /[A-Z]/.test(p)],
  ['digit', 'A number (0–9)', (p) => /[0-9]/.test(p)],
  ['symbol', 'A symbol, e.g. ! @ # $ %', (p) => /[^A-Za-z0-9\s]/.test(p)],
  ['repeat', 'No character 4 times in a row', (p) => !/(.)\1{3}/.test(p)],
  ['personal', 'Not your name, email or business name', (p, c) => !personalParts(c).some((x) => p.toLowerCase().includes(x))],
  ['common', 'Not a common password', (p) => !COMMON.some((w) => p.toLowerCase().replace(/[^a-z0-9]/g, '').includes(w))],
];
function personalParts({ email = '', firstName = '', lastName = '', businessName = '' } = {}) {
  const parts = [email.split('@')[0], firstName, lastName, ...businessName.split(/\s+/)];
  return parts.map((x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '')).filter((x) => x.length >= 3);
}
/** The first broken rule as a sentence, or null when the password is acceptable. */
function passwordProblem(p, ctx = {}) {
  p = String(p ?? '');
  if (p.length > 128) return 'Use at most 128 characters for the password';
  if (p !== p.trim()) return 'The password can’t start or end with a space';
  const broken = RULES.filter(([, , test]) => !test(p, ctx));
  return broken.length ? 'Password needs: ' + broken.map(([, label]) => label.charAt(0).toLowerCase() + label.slice(1)).join('; ') : null;
}
const POLICY = RULES.map(([id, label]) => ({ id, label }));

const passwords = require('./passwords');
const signout = require('./signout');
const hashPassword = passwords.hash;

// ---------- business IDs ----------
function newCode() {
  for (;;) {
    const bytes = crypto.randomBytes(8);
    const raw = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
    const code = raw.slice(0, 4) + '-' + raw.slice(4);
    if (!businesses().some((b) => b.code === code)) return code;
  }
}
/** "abcd efgh", "ABCD-EFGH" and "abcdefgh" all mean the same business ID. */
const normCode = (c) => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const findByCode = (c) => { const n = normCode(c); return n.length === 8 ? businesses().find((b) => normCode(b.code) === n && !b.closed) || null : null; };

// ---------- cookie ----------
function secret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const db = getDb();
  if (!db.accountSecret) { db.accountSecret = crypto.randomBytes(32).toString('hex'); saveDb(); }
  return db.accountSecret;
}
function sign(obj) {
  const body = Buffer.from(JSON.stringify(obj)).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', 'owner:' + secret()).update(body).digest('base64url');
}
function unsign(value) {
  if (typeof value !== 'string') return null;
  const [body, mac] = value.split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', 'owner:' + secret()).update(body).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try { const o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); return o && typeof o === 'object' ? o : null; } catch { return null; }
}
const nowSec = () => Date.now() / 1000;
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
function cookieFor(o, iat = nowSec()) {
  const now = nowSec(), max = iat + maxDays * 86400, exp = Math.min(now + idleMinutes * 60, max);
  return `${cookieName()}=${sign({ oid: o.id, v: o.tokenVersion || 0, iat, max, t: now, exp })}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.round(exp - now))}${secure ? '; Secure' : ''}`;
}
// Signing out clears both names (the older one may still be there from before).
const clearCookie = () => [...new Set([cookieName(), COOKIE])].map((n) => `${n}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
const live = (s) => !!s && typeof s.exp === 'number' && s.exp > nowSec() && s.max > nowSec();

/** { owner, s } for a signed-in owner, or { expired: true } when their session ran out, or null. */
function session(req) {
  let expired = false;
  for (const value of readCookies(req)) {
    const s = unsign(value);
    if (!s) continue;
    if (!live(s)) { expired = true; continue; }
    const o = owners().find((x) => x.id === s.oid);
    if (!o || o.disabled || (o.tokenVersion || 0) !== s.v || signout.ended(o, s)) continue;
    return { owner: o, s };
  }
  return expired ? { expired: true } : null;
}
/** Push the timeout back when the owner does something (not for background refreshes). */
function refresh(req, res, x) {
  if (!x?.owner || res.headersSent || req.headers['x-background'] || nowSec() - (x.s.t || 0) < Math.min(30, idleMinutes * 15)) return;
  res.setHeader('Set-Cookie', cookieFor(x.owner, x.s.iat));
}

// ---------- slowing down guessing and sign-up floods ----------
// Counted with the data, so every copy of the app counts the same tries (attempts.js).
let tries = null;
const counter = () => tries || (tries = require('./attempts').make(() => getDb(), () => saveDb(), 'owner:'));
const tooMany = (key, max) => counter().tooMany(key, max);
const note = (key) => counter().note(key);

const publicOwner = (o) => ({ id: o.id, email: o.email, firstName: o.firstName, lastName: o.lastName, name: `${o.firstName} ${o.lastName}`, ...(o.demo && { demo: true }) });
const publicBusiness = (b) => b && ({ id: b.id, code: b.code, name: b.name, type: b.type, createdAt: b.createdAt, ...(b.demo && { demo: true }) });
const businessOf = (o) => businesses().find((b) => b.id === o.businessId) || null;

/**
 * POST /api/owner/register | login | logout, GET /api/owner/me, /api/owner/policy.
 * ctx: send, fail, ip, createPlace(business) -> internal restaurant id, onRegistered(owner, business), onSignIn(owner).
 * Returns true when it handled the request.
 */
async function handle(req, res, m, p, body, ctx) {
  const { send, fail } = ctx;
  if (m === 'GET' && p === '/api/owner/policy') return send(res, 200, { rules: POLICY }), true;
  if (m === 'GET' && p === '/api/owner/me') {
    const x = session(req);
    // demo: the demo business's admin/admin sign-in is on (the sign-in pages offer it).
    if (!x?.owner) return send(res, 200, { owner: null, expired: !!x?.expired, ...(owners().some((o) => o.demo && !o.disabled) && { demo: true }) }), true;
    refresh(req, res, x);
    return send(res, 200, { owner: publicOwner(x.owner), business: publicBusiness(businessOf(x.owner)) }), true;
  }
  if (m !== 'POST') return false;
  if (p === '/api/owner/logout') {
    // Every sign-in this device sent is over, even if the phone keeps (or brings back) its cookie.
    let ended = false;
    for (const s of readCookies(req).map(unsign)) { const o = s && owners().find((x) => x.id === s.oid); if (o && signout.end(o, s)) ended = true; }
    if (ended) saveDb();
    return send(res, 200, { ok: true }, { 'Set-Cookie': clearCookie() }), true;
  }

  if (p === '/api/owner/register') {
    const type = body.type === 'household' ? 'household' : body.type === 'commercial' ? 'commercial' : null;
    if (!type) return fail(res, 400, 'Choose commercial or household use'), true;
    if (type === 'household') return fail(res, 400, 'Household accounts are coming soon'), true;
    const businessName = cleanName(body.businessName).slice(0, 80);
    const firstName = cleanName(body.firstName), lastName = cleanName(body.lastName), email = cleanEmail(body.email);
    if (businessName.length < 2) return fail(res, 400, 'Enter the business name'), true;
    if (!NAME_RE.test(firstName)) return fail(res, 400, 'Enter your first name (letters only)'), true;
    if (!NAME_RE.test(lastName)) return fail(res, 400, 'Enter your last name (letters only)'), true;
    if (email.length > 254 || !EMAIL_RE.test(email)) return fail(res, 400, 'Enter a valid email address'), true;
    const bad = passwordProblem(body.password, { email, firstName, lastName, businessName });
    if (bad) return fail(res, 400, bad), true;
    if (body.confirm !== undefined && body.confirm !== body.password) return fail(res, 400, 'The two passwords don’t match'), true;
    if (tooMany('reg:' + ctx.ip, 5)) return fail(res, 429, 'Too many sign-ups from here. Try again later.'), true;
    if (owners().some((o) => o.email === email)) return fail(res, 409, 'An account with that email already exists. Sign in instead.'), true;
    const now = new Date().toISOString();
    const business = { id: '', code: newCode(), name: businessName, type, createdAt: now };
    business.id = ctx.createPlace(business);
    const { hash } = await hashPassword(body.password);
    const owner = { id: crypto.randomBytes(8).toString('hex'), businessId: business.id, email, firstName, lastName, hash, tokenVersion: 0, createdAt: now, lastLoginAt: now };
    business.ownerId = owner.id;
    businesses().push(business);
    owners().push(owner);
    note('reg:' + ctx.ip);
    ctx.onRegistered?.(owner, business);
    saveDb();
    return send(res, 200, { owner: publicOwner(owner), business: publicBusiness(business) }, { 'Set-Cookie': cookieFor(owner) }), true;
  }

  if (p === '/api/owner/login') {
    const email = cleanEmail(body.email);
    const key = 'login:' + ctx.ip + ':' + email;
    if (tooMany(key, 8) || tooMany('loginip:' + ctx.ip, 30)) return fail(res, 429, 'Too many wrong passwords. Wait 15 minutes and try again.'), true;
    const o = owners().find((x) => x.email === email && !x.disabled);
    // Check a password even for unknown emails, so timing doesn't reveal which exist.
    const { ok } = await passwords.verify(o || null, body.password); // an older hash is upgraded here, saved below
    if (!ok) { note(key); note('loginip:' + ctx.ip); return fail(res, 401, 'Wrong email or password'), true; }
    counter().clear(key);
    o.lastLoginAt = new Date().toISOString();
    saveDb();
    ctx.onSignIn?.(o);
    return send(res, 200, { owner: publicOwner(o), business: publicBusiness(businessOf(o)) }, { 'Set-Cookie': cookieFor(o) }), true;
  }
  return false;
}

// ---------- the demo business (admin/admin) ----------
/**
 * Turns the demo business's owner sign-in (email "admin", password "admin") on or off.
 * On: makes the "Demo Kitchen" business the first time (createPlace + seed fill it). Returns the
 * business, null when off, or 'taken' when a real owner already uses "admin".
 */
function setDemo(on, { createPlace, seed } = {}) {
  let o = owners().find((x) => x.demo);
  if (!on) {
    if (o && !o.disabled) { o.disabled = true; o.tokenVersion = (o.tokenVersion || 0) + 1; saveDb(); }
    return null;
  }
  if (owners().some((x) => x.email === 'admin' && !x.demo)) return 'taken';
  let b = o && businessOf(o);
  if (!b) {
    const now = new Date().toISOString();
    b = { id: '', code: newCode(), name: 'Demo Kitchen', type: 'commercial', demo: true, createdAt: now };
    b.id = createPlace(b);
    o = { id: crypto.randomBytes(8).toString('hex'), businessId: b.id, email: 'admin', firstName: 'Demo', lastName: 'Admin', demo: true,
      hash: passwords.hashSync('admin').hash, tokenVersion: 0, createdAt: now, lastLoginAt: null };
    b.ownerId = o.id;
    businesses().push(b);
    owners().push(o);
    seed?.(b.id);
  } else if (o.disabled) {
    o.disabled = false;
  }
  saveDb();
  return b;
}

module.exports = { setDemo, COOKIE, init, handle, session, refresh, passwordProblem, POLICY, findByCode, normCode, businessOf, publicBusiness, businesses, owners, clearCookie, hashPassword };
