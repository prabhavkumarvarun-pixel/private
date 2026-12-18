'use strict';
/**
 * Sending email. No dependencies: Resend's HTTP API (https://resend.com) through fetch, because
 * Railway blocks outgoing SMTP on most plans.
 *
 * Settings:
 *   RESEND_API_KEY  turns email on (and with it, email verification when people register).
 *   EMAIL_FROM      who the email is from, e.g. "Supply List <no-reply@yourdomain.com>". The domain must be
 *                   verified in Resend. Without it, Resend's test sender is used, which only delivers to the
 *                   email address of the Resend account itself.
 *   EMAIL_PROVIDER  "resend" (the default with a key), "console" (print emails in the log, for running it
 *                   on your own computer) or "memory" (kept in `outbox`, for the tests).
 */
const PROVIDER = String(process.env.EMAIL_PROVIDER || (process.env.RESEND_API_KEY ? 'resend' : '')).trim().toLowerCase();
const FROM = String(process.env.EMAIL_FROM || 'Supply List <onboarding@resend.dev>').trim();
const outbox = [];

const enabled = () => ['resend', 'console', 'memory'].includes(PROVIDER);

/** Send one email. Throws if it could not be sent. */
async function send({ to, subject, text, html }) {
  if (PROVIDER === 'memory') { outbox.push({ to, subject, text, html, at: Date.now() }); return; }
  if (PROVIDER === 'console') { console.log(`\n[email to ${to}] ${subject}\n${text}\n`); return; }
  if (PROVIDER !== 'resend') throw new Error('Email is not set up');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: FROM, to: [to], subject, text, html }),
    });
    if (!r.ok) {
      const detail = (await r.text().catch(() => '')).slice(0, 300);
      console.error(`Email to ${to.replace(/^(.).*@/, '$1***@')} failed: ${r.status} ${detail}`);
      throw new Error('send failed');
    }
  } finally { clearTimeout(timer); }
}

module.exports = { enabled, send, outbox, PROVIDER, FROM };
