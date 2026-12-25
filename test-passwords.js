'use strict';
// Passwords: Argon2id for new ones, older scrypt hashes still work and are upgraded at sign-in.
const assert = require('assert');
const crypto = require('crypto');
const passwords = require('./passwords');

(async () => {
  const { hash } = await passwords.hash('Cardamom#Pod2027');
  assert.match(hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/, 'Argon2id with the OWASP settings');
  assert.ok(!hash.includes('Cardamom'), 'the password is not in the hash');
  assert.notStrictEqual((await passwords.hash('Cardamom#Pod2027')).hash, hash, 'a new random salt each time');
  assert.deepStrictEqual(await passwords.verify({ hash }, 'Cardamom#Pod2027'), { ok: true });
  assert.deepStrictEqual(await passwords.verify({ hash }, 'cardamom#pod2027'), { ok: false });
  assert.deepStrictEqual(await passwords.verify({ hash: '$argon2id$broken' }, 'x'), { ok: false }, 'a damaged hash just fails');
  assert.deepStrictEqual(await passwords.verify(null, 'x'), { ok: false }, 'no such account');

  // An account from before: scrypt hash + salt.
  const salt = crypto.randomBytes(16).toString('hex');
  const old = { salt, hash: crypto.scryptSync('mustard-seeds-4', salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex') };
  const before = { ...old };
  assert.deepStrictEqual(await passwords.verify(old, 'wrong-password'), { ok: false });
  assert.deepStrictEqual(old, before, 'a wrong password changes nothing');
  assert.deepStrictEqual(await passwords.verify(old, 'mustard-seeds-4'), { ok: true, upgraded: true });
  assert.ok(passwords.isArgon(old.hash) && !('salt' in old), 'moved to Argon2id at sign-in');
  assert.deepStrictEqual(await passwords.verify(old, 'mustard-seeds-4'), { ok: true }, 'and still signs in');

  // An unknown account takes about as long as a wrong password (nobody can tell which names exist).
  const time = async (f) => { const t = process.hrtime.bigint(); await f(); return Number(process.hrtime.bigint() - t) / 1e6; };
  await passwords.verify(null, 'warm-up');
  const known = await time(() => passwords.verify({ hash }, 'nope')), unknown = await time(() => passwords.verify(null, 'nope'));
  assert.ok(unknown > known / 4, `unknown ${unknown}ms vs known ${known}ms`);
  console.log('All password tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
