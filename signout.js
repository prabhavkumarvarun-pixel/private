'use strict';
/**
 * Signing out for real. A sign-in cookie is signed and can't be changed, but a phone can keep
 * (or bring back) a cookie after "Log out": Android saves its cookies to disk only now and then,
 * so closing the app right after logging out could restore it. So logging out also writes down,
 * on the account, that this one sign-in (known by the moment it started) has ended. A cookie
 * from it is refused from then on, on every copy of the server. Other devices stay signed in.
 */
const nowSec = () => Math.floor(Date.now() / 1000);

/** Has this sign-in been ended? */
const ended = (account, s) => !!s && Array.isArray(account?.signedOut) && account.signedOut.some((x) => x.iat === s.iat);

/** End this sign-in. Old entries (sign-ins that would have run out anyway) are dropped. */
function end(account, s) {
  if (!account || !s || typeof s.iat !== 'number') return false;
  const now = nowSec();
  const keep = (account.signedOut || []).filter((x) => (x.max || 0) > now);
  if (!keep.some((x) => x.iat === s.iat)) keep.push({ iat: s.iat, max: typeof s.max === 'number' ? s.max : now + 90 * 86400 });
  account.signedOut = keep.slice(-50);
  return true;
}
module.exports = { ended, end };
