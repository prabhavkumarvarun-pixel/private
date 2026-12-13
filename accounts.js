'use strict';
/**
 * Staff accounts: username + password, kept in data.json.
 *
 * Passwords are stored only as a scrypt hash (with a random salt per account).
 * The sign-in cookie is signed (HMAC) and names the account and its "token version";
 * removing an account or resetting its password bumps that version, which signs
 * the person out everywhere.
 *
 *   REQUIRE_LOGIN   "on" (default): staff must sign in before using the board.
 *                   "off": the board works without an account (name typed in).
 *   SESSION_SECRET  key that signs the cookie. Without it a random key is created
 *                   once and kept in data.json.
 *   STAFF_CODE      when set, it is also needed to create an account.
 */
const crypto = require('crypto');

const REQUIRED = String(process.env.REQUIRE_LOGIN || 'on').trim().toLowerCase() !== 'off';
const COOKIE = 'sl_acct';
const DAYS = 30;
const USERNAME_RE = /^[a-z0-9._-]{3,30}$/;

let getDb = () => ({});
let saveDb = () => {};
let secure = false;
function init({ db, save, isSecure }) { getDb = db; saveDb = save; secure = !!isSecure; addTestAccount(); }

/**
 * A test account (username "admin", password "admin"), added once. It is a staff
 * account, not the owner page. The owner page warns while it exists; removing it
 * there removes it for good.
 */
function addTestAccount() {
  const db = getDb();
  if (db.testAccountAdded || process.env.NO_TEST_ACCOUNT) return;
  db.testAccountAdded = true;
  if (!users().some((u) => u.username === 'admin')) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync('admin', salt, 64, SCRYPT).toString('hex');
    users().push({ id: crypto.randomBytes(8).toString('hex'), username: 'admin', name: 'Admin (test)', salt, hash, tokenVersion: 0, test: true, createdAt: new Date().toISOString() });
  }
  saveDb();
}
const hasTestAccount = () => users().some((u) => u.test && !u.disabled);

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
const SCRYPT = { N: 16384, r: 8, p: 1 };
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return new Promise((resolve, reject) => crypto.scrypt(String(password), salt, 64, SCRYPT, (e, key) => e ? reject(e) : resolve({ salt, hash: key.toString('hex') })));
}
async function checkPassword(user, password) {
  const { hash } = await hashPassword(password, user.salt);
  const a = Buffer.from(hash, 'hex'), b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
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
  try { const o = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); return o.exp > Date.now() / 1000 ? o : null; } catch { return null; }
}
function readCookie(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === COOKIE) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
const cookieFor = (user) => `${COOKIE}=${sign({ uid: user.id, v: user.tokenVersion || 0, exp: Math.floor(Date.now() / 1000) + DAYS * 86400 })}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DAYS * 86400}${secure ? '; Secure' : ''}`;
const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;

/** The signed-in account, in the same shape as an Okta user. */
function getUser(req) {
  const s = unsign(readCookie(req));
  if (!s) return null;
  const u = users().find((x) => x.id === s.uid);
  if (!u || u.disabled || (u.tokenVersion || 0) !== s.v) return null;
  return { account: true, id: u.id, username: u.username, email: 'acct:' + u.username, name: u.name, restaurants: null };
}

// ---------- slowing down password guessing ----------
const failures = new Map(); // key -> [timestamps]
const WINDOW = 15 * 60 * 1000, MAX_FAILS = 8;
function tooManyTries(key) {
  const now = Date.now();
  const list = (failures.get(key) || []).filter((t) => now - t < WINDOW);
  failures.set(key, list);
  return list.length >= MAX_FAILS;
}
function noteFailure(key) { (failures.get(key) || failures.set(key, []).get(key)).push(Date.now()); }

const publicUser = (u) => ({ id: u.id, username: u.username, name: u.name, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null, ...(u.test && { test: true }) });

/**
 * POST /api/account/register | login | logout.  Returns true when it handled the request.
 * `ctx` gives: send(res, status, obj, headers), fail(res, status, msg), staffCodeOk(code), ip.
 */
async function handle(req, res, p, body, ctx) {
  const { send, fail } = ctx;
  if (p === '/api/account/logout') return send(res, 200, { ok: true }, { 'Set-Cookie': clearCookie() }), true;

  if (p === '/api/account/register') {
    const username = cleanUsername(body.username);
    const name = cleanName(body.name);
    if (!USERNAME_RE.test(username)) return fail(res, 400, 'Username: 3 to 30 letters or numbers (dots, dashes and _ are fine, no spaces)'), true;
    if (!name) return fail(res, 400, 'Please enter your name'), true;
    const bad = passwordProblem(body.password);
    if (bad) return fail(res, 400, bad), true;
    if (!ctx.staffCodeOk(body.code)) return fail(res, 403, 'Wrong staff code. Ask the owner for it.'), true;
    if (tooManyTries('reg:' + ctx.ip)) return fail(res, 429, 'Too many new accounts from here. Try again later.'), true;
    if (users().some((u) => u.username === username)) return fail(res, 409, 'That username is taken. Try another one.'), true;
    const { salt, hash } = await hashPassword(body.password);
    const now = new Date().toISOString();
    const user = { id: crypto.randomBytes(8).toString('hex'), username, name, salt, hash, tokenVersion: 0, createdAt: now, lastLoginAt: now };
    users().push(user);
    noteFailure('reg:' + ctx.ip); // counts accounts made from one place, so it can't be flooded
    saveDb();
    return send(res, 200, { user: publicUser(user) }, { 'Set-Cookie': cookieFor(user) }), true;
  }

  if (p === '/api/account/login') {
    const username = cleanUsername(body.username);
    const key = 'login:' + ctx.ip + ':' + username;
    if (tooManyTries(key)) return fail(res, 429, 'Too many wrong passwords. Wait 15 minutes and try again.'), true;
    const user = users().find((u) => u.username === username && !u.disabled);
    // Check a password even for unknown usernames, so timing doesn't reveal which exist.
    const ok = user ? await checkPassword(user, body.password) : (await hashPassword(body.password), false);
    if (!ok) { noteFailure(key); return fail(res, 401, 'Wrong username or password'), true; }
    failures.delete(key);
    user.lastLoginAt = new Date().toISOString();
    saveDb();
    return send(res, 200, { user: publicUser(user) }, { 'Set-Cookie': cookieFor(user) }), true;
  }
  return false;
}

// ---------- for the owner page ----------
const list = () => users().filter((u) => !u.disabled).map(publicUser).sort((a, b) => a.name.localeCompare(b.name));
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
  Object.assign(u, await hashPassword(password));
  u.tokenVersion = (u.tokenVersion || 0) + 1; // signs them out everywhere
  saveDb();
  return null;
}

module.exports = { REQUIRED, init, hasTestAccount, getUser, handle, list, remove, resetPassword, clearCookie };
