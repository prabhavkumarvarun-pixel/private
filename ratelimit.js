'use strict';
/**
 * Rate limiting: how many requests one address may make, so bots and runaway scripts can't
 * swamp the app. A "token bucket" per address and kind of request: the bucket refills at a
 * steady rate and each request takes one token; a burst is fine, a flood is not.
 *
 * The limits are generous on purpose: a whole kitchen can share one Wi-Fi address, with every
 * phone refreshing its board. Sign-in, registration and guessing business IDs have their own,
 * much stricter limits (accounts.js, owners.js, platform.js).
 *
 * Settings (requests per minute per address): RATE_LIMIT_READ (default 600),
 * RATE_LIMIT_WRITE (default 120), RATE_LIMIT_PAGE (default 600).
 * Requests from this machine itself (localhost) aren't limited.
 */
const KINDS = {
  read: Number(process.env.RATE_LIMIT_READ) || 600,   // API reads
  write: Number(process.env.RATE_LIMIT_WRITE) || 120, // API changes
  page: Number(process.env.RATE_LIMIT_PAGE) || 600,   // pages, scripts, pictures
};
const MAX_TRACKED = 50000; // addresses remembered at once (memory stays small under a flood)
const buckets = new Map(); // "kind|address" -> { tokens, at }

const isLocal = (ip) => !ip || ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

/**
 * Take one token. Returns null when the request may go ahead, or the number of seconds to wait.
 */
function take(kind, ip, now = Date.now()) {
  if (isLocal(ip) && !process.env.RATE_LIMIT_LOCAL) return null;
  const perMin = KINDS[kind] || KINDS.read;
  const burst = Math.max(10, Math.round(perMin / 2)); // up to half a minute's worth at once
  const key = kind + '|' + ip;
  let b = buckets.get(key);
  if (!b) {
    if (buckets.size >= MAX_TRACKED) buckets.delete(buckets.keys().next().value); // forget the oldest
    b = { tokens: burst, at: now };
  } else buckets.delete(key); // re-added below, so the Map stays in last-used order
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 60000) * perMin);
  b.at = now;
  buckets.set(key, b);
  if (b.tokens >= 1) { b.tokens -= 1; return null; }
  return Math.max(1, Math.ceil(((1 - b.tokens) / perMin) * 60));
}

/** Which kind of request this is. */
function kindOf(method, pathname) {
  if (!pathname.startsWith('/api/')) return 'page';
  return method === 'GET' || method === 'HEAD' ? 'read' : 'write';
}

// Addresses that have been quiet for a while are forgotten.
setInterval(() => {
  const old = Date.now() - 10 * 60e3;
  for (const [k, b] of buckets) { if (b.at > old) break; buckets.delete(k); }
}, 60e3).unref();

module.exports = { take, kindOf, KINDS, _buckets: buckets };
