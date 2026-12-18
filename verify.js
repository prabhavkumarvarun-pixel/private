'use strict';
/**
 * Email verification before an account is made (owners registering a business, and staff).
 *
 * Registering keeps the details (with the password already hashed) as a pending sign-up and emails
 * a 6-digit code and a link. The account is only made once the code is typed in or the link is
 * confirmed, within 30 minutes. Codes and links are stored only as hashes.
 */
const crypto = require('crypto');
const mailer = require('./mailer');

const MINUTES = 30;          // how long a code and link work
const MAX_TRIES = 5;         // wrong codes before the sign-up has to start again
const MAX_SENDS = 5;         // emails per sign-up (the first one and resends)
const RESEND_SECONDS = Math.max(0, Number(process.env.VERIFY_RESEND_SECONDS ?? 60)); // wait between emails
const PER_EMAIL_HOUR = 6;    // emails to one address per hour, across sign-ups (no email bombing)

let getDb, saveDb, baseUrl;
const sentTo = new Map(); // email -> times sent in the last hour

function init({ db, save, appUrl }) { getDb = db; saveDb = save; baseUrl = String(appUrl || '').replace(/\/+$/, ''); }
const pending = () => (getDb().pendingSignups ||= []);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const err = (status, message) => Object.assign(new Error(message), { status });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Forget expired sign-ups. */
function prune() {
  const now = Date.now(), list = pending();
  const keep = list.filter((x) => Date.parse(x.expiresAt) > now);
  if (keep.length !== list.length) { getDb().pendingSignups = keep; saveDb(); }
}
function emailAllowed(email) {
  const hour = Date.now() - 3600e3;
  const t = (sentTo.get(email) || []).filter((x) => x > hour);
  sentTo.set(email, t);
  return t.length < PER_EMAIL_HOUR;
}
const resendIn = (p) => Math.max(0, Math.ceil((p.sends[p.sends.length - 1] + RESEND_SECONDS * 1000 - Date.now()) / 1000));
const publicPending = (p) => ({ id: p.id, email: p.email, minutes: MINUTES, resendIn: resendIn(p), sendsLeft: MAX_SENDS - p.sends.length });

/** A new code and link for this sign-up, emailed. */
async function sendCode(p) {
  if (!emailAllowed(p.email)) throw err(429, 'Too many emails to that address. Try again in an hour.');
  const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  const token = crypto.randomBytes(24).toString('base64url');
  p.salt = crypto.randomBytes(8).toString('hex');
  p.codeHash = sha(p.salt + code);
  p.tokenHash = sha(token);
  p.tries = 0;
  p.expiresAt = new Date(Date.now() + MINUTES * 60e3).toISOString();
  const link = baseUrl ? `${baseUrl}/verify?t=${token}` : '';
  const hello = p.name ? `Hi ${p.name},` : 'Hi,';
  const what = p.kind === 'owner' ? `register ${p.label || 'your business'} on Supply List` : `create your Supply List account${p.label ? ` for ${p.label}` : ''}`;
  const text = [hello, '', `Use this code to confirm your email and ${what}:`, '', `    ${code}`, '',
    ...(link ? ['Or open this link:', link, ''] : []),
    `The code and link work for ${MINUTES} minutes.`, '', "If you didn't ask for this, ignore this email. Nothing is made until the email is confirmed."].join('\n');
  const html = `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:480px;margin:0 auto;padding:24px;color:#1c1d1f">
<p style="font-size:16px">${esc(hello)}</p>
<p style="font-size:16px">Use this code to confirm your email and ${esc(what)}:</p>
<p style="font-size:34px;font-weight:800;letter-spacing:8px;margin:18px 0;padding:14px;text-align:center;background:#f5f5f4;border-radius:12px">${code}</p>
${link ? `<p style="text-align:center;margin:22px 0"><a href="${esc(link)}" style="display:inline-block;background:#2f3437;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px">Confirm my email</a></p>` : ''}
<p style="font-size:14px;color:#6b6e72">The code and link work for ${MINUTES} minutes. If you didn't ask for this, ignore this email: nothing is made until the email is confirmed.</p>
</div>`;
  try {
    await mailer.send({ to: p.email, subject: `${code} is your Supply List code`, text, html });
  } catch (e) {
    if (e.status) throw e;
    throw err(502, "We couldn't send the email right now. Check the address and try again in a minute.");
  }
  sentTo.get(p.email).push(Date.now());
  p.sends.push(Date.now());
}

/**
 * Start a sign-up: keep `payload` until the email is confirmed.
 * kind: 'owner' or 'staff'; name: who to greet; label: the business name for the email.
 */
async function start({ kind, email, name, label, payload }) {
  prune();
  const p = { id: crypto.randomBytes(12).toString('hex'), kind, email, name, label, payload, sends: [], createdAt: new Date().toISOString() };
  await sendCode(p); // throws before anything is kept
  // One sign-up per email and kind: a new one replaces the old.
  getDb().pendingSignups = pending().filter((x) => !(x.kind === kind && x.email === email));
  pending().push(p);
  saveDb();
  return publicPending(p);
}

const find = (id) => { prune(); return pending().find((x) => x.id === String(id || '')) || null; };
const gone = () => err(410, 'This sign-up has expired. Please register again.');
const remove = (p) => { getDb().pendingSignups = pending().filter((x) => x !== p); saveDb(); };

async function resend(id) {
  const p = find(id);
  if (!p) throw gone();
  if (resendIn(p) > 0) throw err(429, `Wait ${resendIn(p)} seconds before sending another email.`);
  if (p.sends.length >= MAX_SENDS) throw err(429, 'No more emails for this sign-up. Please register again.');
  await sendCode(p);
  saveDb();
  return publicPending(p);
}

/** The 6-digit code: returns the sign-up (now removed) when it is right. */
function checkCode(id, code) {
  const p = find(id);
  if (!p) throw gone();
  const c = String(code ?? '').replace(/\D/g, '');
  if (c.length !== 6) throw err(400, 'Enter the 6-digit code from the email.');
  const ok = crypto.timingSafeEqual(Buffer.from(sha(p.salt + c), 'hex'), Buffer.from(p.codeHash, 'hex'));
  if (!ok) {
    // The same wrong code again (a double tap, or pressing the button again) only counts once.
    const h = sha(p.salt + c);
    if (p.lastWrong !== h) { p.tries++; p.lastWrong = h; }
    if (p.tries >= MAX_TRIES) { remove(p); throw err(429, 'Too many wrong codes. Please register again.'); }
    saveDb();
    const left = MAX_TRIES - p.tries;
    throw err(400, `That code isn't right. ${left} ${left === 1 ? 'try' : 'tries'} left.`);
  }
  remove(p);
  return p;
}

/** The link from the email: returns the sign-up (now removed). */
function checkToken(token) {
  prune();
  const h = sha(String(token || ''));
  const p = pending().find((x) => x.tokenHash === h);
  if (!p) throw err(410, 'This link has expired or was already used. Please register again.');
  remove(p);
  return p;
}

module.exports = { init, start, resend, checkCode, checkToken, enabled: mailer.enabled, MINUTES };
