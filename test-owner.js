'use strict';
// Test helper: an owner who covers the version 1.0 restaurants (CB and KCE), so the older tests
// can use the admin console the way the owner did before version 2 (no PIN any more).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const EMAIL = 'owner@example.com';
const PASSWORD = 'Correct-Horse-42!';

/** Put the owner into data.json (before the server starts). */
function seedOwner(dataDir, restaurants = ['cb', 'kce']) {
  const file = path.join(dataDir, 'data.json');
  const db = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(PASSWORD, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  db.owners = [...(db.owners || []), { id: 'a1b2c3d4e5f60718', email: EMAIL, firstName: 'Test', lastName: 'Owner', restaurants, salt, hash, tokenVersion: 0, createdAt: new Date().toISOString() }];
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(db));
}
/** Sign in and return the cookie header value. */
async function ownerCookie(base, email = EMAIL, password = PASSWORD) {
  const r = await fetch(base + '/api/owner/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) });
  if (!r.ok) throw new Error('owner sign-in failed: ' + r.status);
  return r.headers.get('set-cookie').split(';')[0];
}
module.exports = { seedOwner, ownerCookie, EMAIL, PASSWORD };
