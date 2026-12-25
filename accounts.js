'use strict';
/**
 * Staff accounts: username + password, kept in data.json.
 *
 * Passwords are stored only as an Argon2id hash (passwords.js); older scrypt hashes move over at sign-in.
 * The sign-in cookie is signed (HMAC) and names the account and its "token version";
 * removing an account or resetting its password bumps that version, which signs
 * the person out everywhere.
 *
 *   REQUIRE_LOGIN   "on" (default): staff must sign in before using the board.
 *                   "off": the board works without an account (name typed in).
 *   SESSION_SECRET  key that signs the cookie. Without it a random key is created
 *                   once and kept in data.json.
 *   STAFF_CODE      when set, it is also needed to create an account.
 *
 * Version 2: every account belongs to a business. Staff give the business ID (from the
 * owner) when they create their account, or join with it later; they only see that business.
 *   SESSION_IDLE_MINUTES  sign out after this long without using the app (default 480 = 8 hours).
 *   SESSION_MAX_DAYS      sign in again after this many days even when active (default 7).
 *
 * Session timeout: the cookie holds when it was signed in (iat) and when it runs
 * out (exp). Using the app pushes exp forward (refresh); background polling does
 * not, so a phone left open on the board still times out.
 */
const crypto = require('crypto');

const REQUIRED = String(process.env.REQUIRE_LOGIN || 'on').trim().toLowerCase() !== 'off';
const COOKIE = 'sl_acct';
// Over HTTPS the cookie is named "__Host-…": browsers then only accept it from this exact site,
// sent over HTTPS, for the whole site (no other subdomain can set or replace it).
const cookieName = () => (secure ? '__Host-' : '') + COOKIE;
const minutes = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const IDLE_MINUTES = minutes(process.env.SESSION_IDLE_MINUTES, 480);
const MAX_DAYS = minutes(process.env.SESSION_MAX_DAYS, 7);
const RENEW_AFTER = Math.min(60, IDLE_MINUTES * 15); // seconds between cookie refreshes (a quarter of the idle time, at most a minute)
const USERNAME_RE = /^[a-z0-9._-]{3,30}$/;

let getDb = () => ({});
let saveDb = () => {};
let secure = false;
let openWithoutBusiness = false; // version 1.0 setup: accounts without a business see every restaurant
function init({ db, save, isSecure, legacy }) { getDb = db; saveDb = save; secure = !!isSecure; openWithoutBusiness = !!legacy; if (legacy) addTestAccount(); }

/**
 * The test account (username "admin", password "admin"): a staff account, not the admin console.
 * Version 1.0 added it once (still done for the version 1.0 tests). Now the server turns it on for one
 * business with setTestAccount(businessId), or off with setTestAccount(null).
 */
function addTestAccount() {
  const db = getDb();
  if (db.testAccountAdded || process.env.NO_TEST_ACCOUNT) return;
  db.testAccountAdded = true;
  if (!users().some((u) => u.username === 'admin')) users().push(newTestUser());
  saveDb();
}
function newTestUser() {
  const { hash } = passwords.hashSync('admin');
  return { id: crypto.randomBytes(8).toString('hex'), username: 'admin', name: 'Admin (test)', hash, tokenVersion: 0, test: true, createdAt: new Date().toISOString() };
}
/** Returns 'on', 'off', 'unchanged' or 'taken' (a real account already uses the name "admin"). */
function setTestAccount(businessId) {
  let u = users().find((x) => x.username === 'admin');
  if (u && !u.test) return businessId ? 'taken' : 'unchanged';
  if (!businessId) {
    if (!u || u.disabled) return 'unchanged';
    u.disabled = true; u.tokenVersion = (u.tokenVersion || 0) + 1; saveDb(); return 'off';
  }
  if (!u) { u = newTestUser(); users().push(u); }
  else {
    if (!u.disabled && u.businessId === businessId) return 'unchanged';
    // A fresh password hash and sign-in for everyone who had it before.
    Object.assign(u, newTestUser(), { id: u.id, createdAt: u.createdAt, tokenVersion: (u.tokenVersion || 0) + 1 });
    delete u.disabled;
  }
  u.businessId = businessId;
  saveDb();
  return 'on';
}
const hasTestAccount = () => users().some((u) => u.test && !u.disabled);
/** The business the test account is in, while it is on. */
const testAccountBusiness = () => users().find((u) => u.test && !u.disabled)?.businessId || null;

function secret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const db = getDb();
  if (!db.accountSecret) { db.accountSecret = crypto.randomBytes(32).toString('hex'); saveDb(); }
  return db.accountSecret;
}
const users = () => (getDb().users ||= []);
const cleanUsername = (u) => String(u ?? '').trim().toLowerCase();
const cleanName = (n) => String(n ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);

// ---------- passwords ----------
const passwords = require('./passwords');
const signout = require('./signout');
const hashPassword = passwords.hash;
function passwordProblem(p) {
  p = String(p ?? '');
  if (p.length < 8) return 'Use at least 8 characters for the password';
  if (p.length > 200) return 'That password is too long';
  return null;
}

// ---------- cookie ----------
function sign(obj) {
  const body = Buffer.from(JSON.stringify(obj)).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', secret()).update(body).digest('base64url');
}
function unsign(value) {
  if (typeof value !== 'string') return null;
  const [body, mac] = value.split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', secret()).update(body).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try { const o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); return o && typeof o === 'object' ? o : null; } catch { return null; }
}
const nowSec = () => Date.now() / 1000; // with fractions, so short test timeouts are exact
/** A signed value that has not run out: either its idle time or its hard limit. */
function live(o) { return !!o && typeof o.exp === 'number' && o.exp > Date.now() / 1000 && (typeof o.max !== 'number' || o.max > Date.now() / 1000); }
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
/** A new session cookie, or a refreshed one keeping the original sign-in time. */
function cookieFor(user, iat = nowSec()) {
  const now = nowSec(), max = iat + MAX_DAYS * 86400;
  const exp = Math.min(now + IDLE_MINUTES * 60, max);
  return `${cookieName()}=${sign({ uid: user.id, v: user.tokenVersion || 0, iat, max, t: now, exp })}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.round(exp - now))}${secure ? '; Secure' : ''}`;
}
// Signing out clears both names (the older one may still be there from before).
const clearCookie = () => [...new Set([cookieName(), COOKIE])].map((n) => `${n}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);

/** The signed-in account, in the same shape as an Okta user. */
function session(req) {
  for (const value of readCookies(req)) {
    const s = unsign(value);
    if (!live(s) || typeof s.iat !== 'number') continue; // cookies from before timeouts existed sign in again
    const u = users().find((x) => x.id === s.uid);
    if (!u || u.disabled || (u.tokenVersion || 0) !== s.v || signout.ended(u, s)) continue;
    return { s, u };
  }
  return null;
}
function getUser(req) {
  const x = session(req);
  if (!x) return null;
  const { u } = x;
  return { account: true, id: u.id, username: u.username, email: 'acct:' + u.username, name: u.name, businessId: u.businessId || null, restaurants: u.businessId ? [u.businessId] : openWithoutBusiness ? null : [] };
}
/** The person used the app: push the timeout back (at most once a minute). */
function refresh(req, res) {
  const x = session(req);
  if (!x || nowSec() - (x.s.t || 0) < RENEW_AFTER || res.headersSent) return;
  res.setHeader('Set-Cookie', cookieFor(x.u, x.s.iat));
}
/** True when the visitor had a real session that has since timed out. */
function timedOut(req) {
  if (session(req)) return false;
  return readCookies(req).map(unsign).some((s) => !!s && typeof s.exp === 'number' && !live(s));
}

/** Short-lived signed tokens (the admin portal's unlock). */
function makeToken(data, idleMinutes) { return sign({ ...data, t: nowSec(), exp: nowSec() + idleMinutes * 60 }); }
/** 'ok' | 'expired' | 'bad' */
function checkToken(value, match) {
  const o = unsign(value);
  if (!o || Object.keys(match).some((k) => o[k] !== match[k])) return { state: 'bad' };
  return live(o) ? { state: 'ok', token: o } : { state: 'expired' };
}

// ---------- slowing down password guessing ----------
// Counted with the data, so every copy of the app counts the same tries (attempts.js).
const MAX_FAILS = 8;
let tries = null;
const counter = () => tries || (tries = require('./attempts').make(() => getDb(), () => saveDb(), 'staff:'));
const tooManyTries = (key) => counter().tooMany(key, MAX_FAILS);
const noteFailure = (key) => counter().note(key);

const publicUser = (u) => ({ id: u.id, username: u.username, name: u.name, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null, ...(u.test && { test: true }), ...(u.disabled && { suspended: true, suspendedBy: u.suspendedBy || 'owner', suspendedAt: u.suspendedAt || null }), ...(u.addedBy && { addedBy: u.addedBy }) });
/** The business for a business ID typed by staff, or an error message. */
function businessFor(code, ctx) {
  if (!String(code ?? '').trim()) return { error: 'Enter your business ID. The owner can find it in the admin console.' };
  const b = ctx.findBusiness?.(code);
  return b ? { business: b } : { error: 'No business has that ID. Check it with the owner (it looks like ABCD-2345).' };
}

/**
 * POST /api/account/register | login | logout.  Returns true when it handled the request.
 * `ctx` gives: send(res, status, obj, headers), fail(res, status, msg), staffCodeOk(code), ip.
 */
async function handle(req, res, p, body, ctx) {
  const { send, fail } = ctx;
  if (p === '/api/account/logout') {
    // Every sign-in this device sent is over, even if the phone keeps (or brings back) its cookie.
    let ended = false;
    for (const s of readCookies(req).map(unsign)) { const u = s && users().find((x) => x.id === s.uid); if (u && signout.end(u, s)) ended = true; }
    if (ended) saveDb();
    return send(res, 200, { ok: true }, { 'Set-Cookie': clearCookie() }), true;
  }

  if (p === '/api/account/register') {
    const username = cleanUsername(body.username);
    const name = cleanName(body.name);
    if (!USERNAME_RE.test(username)) return fail(res, 400, 'Username: 3 to 30 letters or numbers (dots, dashes and _ are fine, no spaces)'), true;
    if (!name) return fail(res, 400, 'Please enter your name'), true;
    const bad = passwordProblem(body.password);
    if (bad) return fail(res, 400, bad), true;
    if (!ctx.staffCodeOk(body.code)) return fail(res, 403, 'Wrong staff code. Ask the owner for it.'), true;
    if (tooManyTries('reg:' + ctx.ip)) return fail(res, 429, 'Too many new accounts from here. Try again later.'), true;
    // Guessing business IDs is slowed down like passwords.
    if (tooManyTries('biz:' + ctx.ip)) return fail(res, 429, 'Too many wrong business IDs. Wait 15 minutes and try again.'), true;
    const biz = openWithoutBusiness && !body.businessId ? {} : businessFor(body.businessId, ctx);
    if (biz.error) { if (String(body.businessId ?? '').trim()) noteFailure('biz:' + ctx.ip); return fail(res, 400, biz.error), true; }
    if (users().some((u) => u.username === username)) return fail(res, 409, 'That username is taken. Try another one.'), true;
    const { hash } = await hashPassword(body.password);
    const now = new Date().toISOString();
    const user = { id: crypto.randomBytes(8).toString('hex'), username, name, hash, tokenVersion: 0, createdAt: now, lastLoginAt: now, ...(biz.business && { businessId: biz.business.id }) };
    users().push(user);
    noteFailure('reg:' + ctx.ip); // counts accounts made from one place, so it can't be flooded
    saveDb();
    ctx.onEvent?.(user, 'staff-registered');
    return send(res, 200, { user: publicUser(user), business: biz.business ? { name: biz.business.name } : null }, { 'Set-Cookie': cookieFor(user) }), true;
  }

  // A signed-in account without a business (made before version 2) joins one with its ID.
  if (p === '/api/account/join') {
    const x = session(req);
    if (!x) return send(res, 401, { error: 'Please sign in', login: true }), true;
    if (tooManyTries('biz:' + ctx.ip)) return fail(res, 429, 'Too many wrong business IDs. Wait 15 minutes and try again.'), true;
    const biz = businessFor(body.businessId, ctx);
    if (biz.error) { noteFailure('biz:' + ctx.ip); return fail(res, 400, biz.error), true; }
    if (x.u.businessId && x.u.businessId !== biz.business.id) return fail(res, 409, 'Your account already belongs to a business. Ask its owner to remove you first.'), true;
    x.u.businessId = biz.business.id;
    saveDb();
    ctx.onEvent?.(x.u, 'staff-joined');
    return send(res, 200, { ok: true, business: { name: biz.business.name } }), true;
  }

  if (p === '/api/account/login') {
    const username = cleanUsername(body.username);
    const key = 'login:' + ctx.ip + ':' + username;
    if (tooManyTries(key)) return fail(res, 429, 'Too many wrong passwords. Wait 15 minutes and try again.'), true;
    const user = users().find((u) => u.username === username && !u.disabled);
    // Check a password even for unknown usernames, so timing doesn't reveal which exist.
    const { ok } = await passwords.verify(user || null, body.password); // an older hash is upgraded here, saved below
    if (!ok) { noteFailure(key); return fail(res, 401, 'Wrong username or password'), true; }
    counter().clear(key);
    user.lastLoginAt = new Date().toISOString();
    saveDb();
    ctx.onEvent?.(user, 'signed-in');
    return send(res, 200, { user: publicUser(user) }, { 'Set-Cookie': cookieFor(user) }), true;
  }
  return false;
}

// ---------- for the owner page ----------
/** Accounts of these businesses (everyone's, for the version 1.0 setup that covers every restaurant). */
// Suspended people are listed too (so they can be reactivated); a test account that is off is not.
const shown = (u) => !(u.test && u.disabled);
const list = (rids, all = false) => users().filter((u) => shown(u) && (all ? !u.businessId || rids.includes(u.businessId) : rids.includes(u.businessId))).map(publicUser).sort((a, b) => a.name.localeCompare(b.name));
const inBusiness = (id, rids, all = false) => { const u = users().find((x) => x.id === id && shown(x)); return !!u && (all ? !u.businessId || rids.includes(u.businessId) : rids.includes(u.businessId)); };
const findUser = (id) => users().find((x) => x.id === id) || null;

/** The owner (or support) makes an account for someone. Returns { user } or { status, error }. */
async function addAccount({ name, username, password, businessId, addedBy }) {
  username = cleanUsername(username); name = cleanName(name);
  if (!name) return { status: 400, error: 'Enter their name' };
  if (!USERNAME_RE.test(username)) return { status: 400, error: 'Username: 3 to 30 letters or numbers (dots, dashes and _ are fine, no spaces)' };
  const bad = passwordProblem(password);
  if (bad) return { status: 400, error: bad };
  if (users().some((u) => u.username === username)) return { status: 409, error: 'That username is taken. Try another one.' };
  const { hash } = await hashPassword(password);
  const user = { id: crypto.randomBytes(8).toString('hex'), username, name, hash, tokenVersion: 0, createdAt: new Date().toISOString(), lastLoginAt: null, businessId, ...(addedBy && { addedBy }) };
  users().push(user);
  saveDb();
  return { user: publicUser(user) };
}

/**
 * Suspend (signed out, can't sign in, nothing deleted) or reactivate. `by` is 'owner' or 'support';
 * an owner can't undo a suspension by Supply List support. Returns null, or { status, error }.
 */
function setSuspended(id, on, by) {
  const u = findUser(id);
  if (!u) return { status: 404, error: 'No such account' };
  if (u.test) return { status: 400, error: 'The admin/admin test account is turned on and off with TEST_ACCOUNT_BUSINESS_ID in Railway.' };
  if (on) {
    if (u.disabled) return null;
    u.disabled = true; u.suspendedBy = by; u.suspendedAt = new Date().toISOString();
    u.tokenVersion = (u.tokenVersion || 0) + 1; // signed out everywhere, now
  } else {
    if (!u.disabled) return null;
    if (u.suspendedBy === 'support' && by !== 'support') return { status: 403, error: 'Supply List support suspended this account, so only they can reactivate it.' };
    if (users().some((x) => x !== u && !x.disabled && x.username === u.username)) return { status: 409, error: `Someone else now uses the username ${u.username}, so this account can't come back.` };
    delete u.disabled; delete u.suspendedBy; delete u.suspendedAt;
  }
  saveDb();
  return null;
}
function remove(id) {
  const u = users().find((x) => x.id === id);
  if (!u) return false;
  getDb().users = users().filter((x) => x !== u);
  saveDb();
  return true;
}
async function resetPassword(id, password) {
  const u = users().find((x) => x.id === id);
  if (!u) return 'No such account';
  const bad = passwordProblem(password);
  if (bad) return bad;
  Object.assign(u, await hashPassword(password)); delete u.salt;
  u.tokenVersion = (u.tokenVersion || 0) + 1; // signs them out everywhere
  saveDb();
  return null;
}

module.exports = { ensureSecret: () => { secret(); }, REQUIRED, IDLE_MINUTES, MAX_DAYS, init, hasTestAccount, testAccountBusiness, setTestAccount, getUser, refresh, timedOut, makeToken, checkToken, handle, list, inBusiness, findUser, addAccount, setSuspended, remove, resetPassword, clearCookie };
