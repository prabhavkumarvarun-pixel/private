'use strict';
/**
 * Password hashing for every kind of account (staff, owners, platform admins).
 *
 * New passwords are hashed with Argon2id (OWASP settings: 19 MiB memory, 2 passes, 1 lane),
 * with a random salt kept inside the hash string ("$argon2id$v=19$m=19456,t=2,p=1$salt$hash").
 * Argon2id needs a lot of memory per guess, so a stolen database can't be cracked quickly on
 * graphics cards. Passwords are never stored, logged or sent anywhere in plain text.
 *
 * Accounts made before this have an older scrypt hash (fields `salt` + `hash`). Those still
 * sign in, and are moved to Argon2id the moment their right password is typed: see verify().
 */
const crypto = require('crypto');
const argon2 = require('@node-rs/argon2');

const ARGON = { algorithm: 2 /* Argon2id */, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const SCRYPT = { N: 16384, r: 8, p: 1 }; // the older hashes only

const isArgon = (h) => typeof h === 'string' && h.startsWith('$argon2id$');

/** A new hash for a password: { hash } (the salt is inside it). */
async function hash(password) {
  return { hash: await argon2.hash(String(password ?? ''), ARGON) };
}
/** The same, waiting (only for the built-in test accounts made at start-up). */
function hashSync(password) {
  return { hash: argon2.hashSync(String(password ?? ''), ARGON) };
}

function scrypt(password, salt) {
  return new Promise((resolve, reject) => crypto.scrypt(String(password ?? ''), salt, 64, SCRYPT, (e, k) => e ? reject(e) : resolve(k)));
}

// Checked against when there is no such account, so a wrong username takes as long as a wrong password.
let dummy;
const dummyHash = async () => dummy || (dummy = (await hash(crypto.randomBytes(16).toString('hex'))).hash);

/**
 * Is this the account's password? Pass the account (or null for an unknown name: the check
 * still takes the usual time). When an older hash matches, the account is moved to Argon2id
 * here: its `hash` is replaced and `salt` removed, and the result says { ok, upgraded } so the
 * caller saves.
 */
async function verify(account, password) {
  const pw = String(password ?? '');
  if (!account || !account.hash) { await argon2.verify(await dummyHash(), pw).catch(() => false); return { ok: false }; }
  if (isArgon(account.hash)) {
    try { return { ok: await argon2.verify(account.hash, pw) }; } catch { return { ok: false }; }
  }
  // Older scrypt hash.
  const got = await scrypt(pw, account.salt || '');
  const want = Buffer.from(account.hash, 'hex');
  const ok = got.length === want.length && crypto.timingSafeEqual(got, want);
  if (!ok) return { ok: false };
  account.hash = (await hash(pw)).hash;
  delete account.salt;
  return { ok: true, upgraded: true };
}

module.exports = { hash, hashSync, verify, isArgon };
