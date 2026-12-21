'use strict';
/**
 * Notifications for the phone app (Android and iPhone). The website's own reminders use Web Push;
 * the app gets real notifications from Google (Firebase Cloud Messaging) and Apple (APNs).
 *
 * Each is switched on by its own Railway variables; without them the app simply has no
 * notifications on that platform, and nothing else changes.
 *
 *   FCM_SERVICE_ACCOUNT   Android: the Firebase service account key (the whole JSON file's text)
 *   APNS_KEY              iPhone: the .p8 key's text (-----BEGIN PRIVATE KEY----- ...)
 *   APNS_KEY_ID           iPhone: the key's 10-character ID
 *   APNS_TEAM_ID          iPhone: the Apple Developer team ID
 *   APNS_BUNDLE_ID        iPhone: the app ID, e.g. app.supplylist.mobile
 *   APNS_SANDBOX          "1" for apps run from Xcode (development builds)
 *
 * send() answers like a web push service: 2xx sent, 404 the phone no longer has the app (forget it).
 */
const crypto = require('crypto');
const http2 = require('http2');

const b64u = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');

// ---- Android: Firebase Cloud Messaging (HTTP v1) ----
let fcmAccount, fcmToken = null;
function fcm() {
  if (fcmAccount !== undefined) return fcmAccount;
  try {
    const a = JSON.parse(process.env.FCM_SERVICE_ACCOUNT || 'null');
    fcmAccount = a && a.client_email && a.private_key && a.project_id ? a : null;
  } catch { fcmAccount = null; }
  return fcmAccount;
}
let fcmPending = null;
/** One Google sign-in at a time, shared by every phone being notified. */
function fcmAccess() {
  if (fcmToken && fcmToken.until > Date.now()) return Promise.resolve(fcmToken.value);
  return (fcmPending ||= fcmSignIn().finally(() => { fcmPending = null; }));
}
async function fcmSignIn() {
  const a = fcm(), now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u({ iss: a.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), a.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Firebase sign-in failed: ' + (j.error_description || j.error || r.status));
  fcmToken = { value: j.access_token, until: Date.now() + (Number(j.expires_in || 3600) - 300) * 1000 };
  return fcmToken.value;
}
async function sendFcm(token, msg) {
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(fcm().project_id)}/messages:send`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + await fcmAccess(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token, notification: { title: msg.title, body: msg.body }, data: { url: msg.url || '/' },
      android: { priority: 'high', notification: { tag: 'order-reminder' } } } }),
    signal: AbortSignal.timeout(10000),
  });
  if (r.ok) return 200;
  const j = await r.json().catch(() => ({}));
  const code = j.error?.details?.find((d) => d.errorCode)?.errorCode || j.error?.status;
  return code === 'UNREGISTERED' || code === 'INVALID_ARGUMENT' || r.status === 404 ? 404 : r.status;
}

// ---- iPhone: Apple Push Notification service ----
const apnsOn = () => !!(process.env.APNS_KEY && process.env.APNS_KEY_ID && process.env.APNS_TEAM_ID && process.env.APNS_BUNDLE_ID);
let apnsJwt = null;
function apnsAuth() {
  if (apnsJwt && apnsJwt.until > Date.now()) return apnsJwt.value;
  const unsigned = `${b64u({ alg: 'ES256', kid: process.env.APNS_KEY_ID })}.${b64u({ iss: process.env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) })}`;
  const key = process.env.APNS_KEY.replace(/\\n/g, '\n');
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  apnsJwt = { value: `${unsigned}.${sig}`, until: Date.now() + 40 * 60 * 1000 }; // Apple wants a new one at least hourly
  return apnsJwt.value;
}
function sendApns(token, msg) {
  const host = process.env.APNS_SANDBOX === '1' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  return new Promise((resolve, reject) => {
    const client = http2.connect(host);
    const done = (fn, v) => { try { client.close(); } catch {} fn(v); };
    client.on('error', (e) => done(reject, e));
    const req = client.request({ ':method': 'POST', ':path': '/3/device/' + token, authorization: 'bearer ' + apnsAuth(),
      'apns-topic': process.env.APNS_BUNDLE_ID, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-collapse-id': 'order-reminder', 'content-type': 'application/json' });
    let status = 0, body = '';
    req.setTimeout(10000, () => { req.close(); done(reject, new Error('Apple did not answer')); });
    req.on('response', (h) => { status = h[':status']; });
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let reason = ''; try { reason = JSON.parse(body).reason || ''; } catch {}
      done(resolve, status === 410 || ['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic'].includes(reason) ? 404 : status);
    });
    req.end(JSON.stringify({ aps: { alert: { title: msg.title, body: msg.body }, sound: 'default' }, url: msg.url || '/' }));
  });
}

/** Which app platforms can get notifications right now. */
const ready = () => ({ android: !!fcm(), ios: apnsOn() });
/** A phone app's push token looks like this. */
const validToken = (platform, token) => typeof token === 'string' && (platform === 'ios' ? /^[0-9a-f]{64,200}$/i.test(token) : platform === 'android' ? /^[\w:.-]{20,4096}$/.test(token) : false);

async function send(sub, msg) {
  if (sub.platform === 'android') return fcm() ? sendFcm(sub.token, msg) : 503;
  if (sub.platform === 'ios') return apnsOn() ? sendApns(sub.token, msg) : 503;
  return 400;
}
/** For tests: forget the cached settings so new variables are read. */
function reset() { fcmAccount = undefined; fcmToken = null; fcmPending = null; apnsJwt = null; }

module.exports = { send, ready, validToken, reset };
