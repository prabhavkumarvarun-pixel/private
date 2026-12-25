'use strict';
/**
 * Several copies of the app (Railway replicas) behind Railway's load balancer: any copy can
 * answer any request, because nothing a request needs is kept only in one copy.
 *  - Sign-ins are signed cookies, checked against the accounts in the database.
 *  - Data: every copy has it all in memory, and they stay the same (store.js: the write lock
 *    and catching up with other copies' changes).
 *  - Work that must happen once, not once per copy (sending boards on order day, reminders,
 *    the daily backup, tidying the job queue), is done by one copy: the leader. Whichever copy
 *    holds the leader lock in PostgreSQL is the leader; if it stops, another takes over within
 *    seconds.
 * This module keeps one connection of its own to PostgreSQL for that: it listens for changes
 * (and new jobs), and holds the leader lock. Without a database there is one copy, the leader.
 */
const crypto = require('crypto');
const os = require('os');
const store = require('./store');

const LEADER_LOCK = 72017002;
const ID = (process.env.RAILWAY_REPLICA_ID || os.hostname() || 'copy').slice(0, 40) + '-' + crypto.randomBytes(3).toString('hex');
const POLL_MS = Number(process.env.CLUSTER_POLL_MS || 2000);
const LEADER_RETRY_MS = Number(process.env.LEADER_RETRY_MS || 5000);

let client = null, leader = !store.enabled, stopped = false, connected = false;
const listeners = new Map(); // channel -> [fn]
const leaderFns = [];
let pollTimer = null, retryTimer = null, catchTimer = null;

function on(channel, fn) {
  if (!listeners.has(channel)) {
    listeners.set(channel, []);
    if (client && connected) client.query(`LISTEN ${channel}`).catch(() => {});
  }
  listeners.get(channel).push(fn);
}
/** fn(true) when this copy becomes the leader, fn(false) when it stops being it. */
const onLeader = (fn) => leaderFns.push(fn);
function setLeader(v) {
  if (leader === v) return;
  leader = v;
  console.log(v ? `This copy (${ID}) now runs the scheduled work.` : `This copy (${ID}) no longer runs the scheduled work.`);
  for (const f of leaderFns) try { f(v); } catch (e) { console.error(e); }
}

/** Fetch other copies' changes soon (several notices in a row become one fetch). */
function soon() {
  if (catchTimer) return;
  catchTimer = store.outside(() => setTimeout(() => { catchTimer = null; store.catchUp().catch((e) => console.error('Could not fetch changes:', e.message)); }, 5));
}

async function connect() {
  if (stopped) return;
  const c = store.client();
  c.on('error', (e) => console.error('Database (listen) connection error:', e.message));
  c.on('end', () => {
    if (client !== c) return;
    client = null; connected = false; setLeader(false);
    if (!stopped) retryTimer = setTimeout(connect, 2000);
  });
  c.on('notification', (n) => {
    if (n.channel === 'supply_changes') { if (Number(n.payload) > store.rev()) soon(); return; }
    for (const f of listeners.get(n.channel) || []) try { f(n.payload); } catch (e) { console.error(e); }
  });
  try {
    await c.connect();
    client = c; connected = true;
    await c.query('LISTEN supply_changes');
    for (const ch of listeners.keys()) await c.query(`LISTEN ${ch}`);
    soon(); // anything missed while not listening
    await tryLead();
  } catch (e) {
    console.error('Could not connect to the database to listen:', e.message);
    c.end().catch(() => {});
    if (client === c) { client = null; connected = false; }
    if (!stopped) retryTimer = setTimeout(connect, 3000);
  }
}
async function tryLead() {
  if (!client || leader || stopped) return;
  try {
    const got = (await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LEADER_LOCK])).rows[0].ok;
    if (got) setLeader(true);
  } catch {}
}

/** Start: listen, catch up every few seconds, and try to be the leader. */
async function start() {
  if (!store.enabled) { leader = true; for (const f of leaderFns) try { f(true); } catch {} return; }
  await connect();
  pollTimer = setInterval(() => {
    store.catchUp().catch(() => {}); // in case a notice was missed
    tryLead();
  }, POLL_MS);
  pollTimer.unref();
  // A copy that holds the lock but lost its connection loses it in PostgreSQL too (it's per connection).
  setInterval(() => { if (!leader) tryLead(); }, LEADER_RETRY_MS).unref();
}
async function stop() {
  stopped = true;
  clearInterval(pollTimer); clearTimeout(retryTimer); clearTimeout(catchTimer);
  const c = client; client = null;
  setLeader(false);
  if (c) await c.end().catch(() => {});
}
/** Tell the copies listening on channel (sent when the current write commits, if in one). */
async function notify(channel, payload = '') {
  if (!store.enabled) { for (const f of listeners.get(channel) || []) setImmediate(() => f(payload)); return; }
  await store.query('SELECT pg_notify($1, $2)', [channel, String(payload)]);
}

module.exports = { ID, start, stop, on, onLeader, isLeader: () => leader, notify, connected: () => connected };
