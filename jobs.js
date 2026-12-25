'use strict';
/**
 * The job queue: slow work (sending notifications to many phones, backups, big imports) is
 * put in the queue and done in the background, so the person who asked gets an answer at
 * once and can carry on. The page can follow a job (GET /api/jobs/:id) to show when it's done.
 *
 * With a database the queue is a table, shared by every copy of the app: any copy can add a
 * job, and whichever copy is free takes it (SELECT ... FOR UPDATE SKIP LOCKED, so two copies
 * never take the same job). A job that fails is tried again later (after 10 s, 20 s, 40 s, ...);
 * after its last try it is marked failed, and the platform page can try it again. A copy that
 * stops in the middle of a job lets go of it after a while, and another copy does it.
 * Without a database the queue is kept in memory (one copy).
 */
const store = require('./store');
const cluster = require('./cluster');

const kinds = new Map(); // kind -> { run, exclusive, label }
const WORKERS = Number(process.env.JOB_WORKERS || 2);
const LEASE_S = Number(process.env.JOB_LEASE_SECONDS || 300); // a job not finished in this time goes back in the queue
const KEEP_DAYS = 14;
const POLL_MS = Number(process.env.JOB_POLL_MS || 5000);
let busy = 0, running = false, wakeTimer = null, pollTimer = null;
const waiters = new Map(); // job id -> [resolve] (someone waiting for it to finish)

// ---------- kept in memory (no database) ----------
const mem = { next: 1, rows: [] };

/** say what a kind of job does: run(payload, job) returns the result (anything JSON). */
function define(kind, run, opts = {}) { kinds.set(kind, { run, exclusive: opts.exclusive !== false, label: opts.label || kind }); }

const pub = (j) => j && ({
  id: String(j.id), kind: j.kind, label: kinds.get(j.kind)?.label || j.kind, status: j.status, attempts: j.attempts, maxAttempts: j.max_attempts,
  businessId: j.business_id || null, result: j.result ?? null, error: j.error || null,
  createdAt: iso(j.created_at), runAt: iso(j.run_at), startedAt: iso(j.started_at), finishedAt: iso(j.finished_at), worker: j.locked_by || null,
});
const iso = (v) => (v ? new Date(v).toISOString() : null);

/**
 * Add a job. opts: businessId, dedupe (a key: a second job with the same key while the first
 * exists is not added; the first is returned), runAt (Date), maxAttempts.
 */
async function enqueue(kind, payload = {}, opts = {}) {
  if (!kinds.has(kind)) throw new Error('Unknown job: ' + kind);
  const max = opts.maxAttempts || 5;
  const runAt = opts.runAt || new Date();
  let job;
  if (store.enabled) {
    const r = await store.query(`INSERT INTO jobs (kind, payload, business_id, max_attempts, run_at, dedupe_key) VALUES ($1, $2::jsonb, $3, $4, $5, $6)
      ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING RETURNING *`, [kind, JSON.stringify(payload), opts.businessId || null, max, runAt, opts.dedupe || null]);
    job = r.rows[0] || (await store.query('SELECT * FROM jobs WHERE dedupe_key = $1', [opts.dedupe])).rows[0];
    if (r.rows[0]) await cluster.notify('supply_jobs', job.id).catch(() => {});
  } else {
    job = opts.dedupe && mem.rows.find((j) => j.dedupe_key === opts.dedupe);
    if (!job) {
      job = { id: mem.next++, kind, payload, business_id: opts.businessId || null, status: 'queued', attempts: 0, max_attempts: max, run_at: runAt,
        locked_by: null, locked_until: null, dedupe_key: opts.dedupe || null, result: null, error: null, created_at: new Date(), started_at: null, finished_at: null };
      mem.rows.push(job);
      wake();
    }
  }
  return pub(job);
}

async function get(id) {
  if (!/^\d{1,18}$/.test(String(id))) return null;
  if (!store.enabled) return pub(mem.rows.find((j) => String(j.id) === String(id)));
  return pub((await store.query('SELECT * FROM jobs WHERE id = $1', [id])).rows[0]);
}
/** The newest jobs (for the platform page), and how many are waiting, running and failed. */
async function list({ limit = 50, status = null } = {}) {
  let rows, counts;
  if (store.enabled) {
    rows = (await store.query(`SELECT * FROM jobs ${status ? 'WHERE status = $2' : ''} ORDER BY id DESC LIMIT $1`, status ? [limit, status] : [limit])).rows;
    counts = Object.fromEntries((await store.query('SELECT status, count(*)::int AS n FROM jobs GROUP BY status')).rows.map((r) => [r.status, r.n]));
  } else {
    rows = mem.rows.filter((j) => !status || j.status === status).slice(-limit).reverse();
    counts = {}; for (const j of mem.rows) counts[j.status] = (counts[j.status] || 0) + 1;
  }
  return { jobs: rows.map(pub), counts: { queued: 0, running: 0, done: 0, failed: 0, ...counts } };
}
/** Try a failed job again. */
async function retry(id) {
  if (!/^\d{1,18}$/.test(String(id))) return null;
  if (store.enabled) {
    const j = (await store.query(`UPDATE jobs SET status = 'queued', run_at = now(), attempts = 0, error = NULL, finished_at = NULL WHERE id = $1 AND status = 'failed' RETURNING *`, [id])).rows[0];
    if (j) await cluster.notify('supply_jobs', j.id).catch(() => {});
    return pub(j);
  }
  const j = mem.rows.find((x) => String(x.id) === String(id) && x.status === 'failed');
  if (j) Object.assign(j, { status: 'queued', run_at: new Date(), attempts: 0, error: null, finished_at: null }), wake();
  return pub(j);
}

/** Wait (up to ms) for a job to finish; its latest state either way. */
async function wait(id, ms) {
  const now = await get(id);
  if (!now || now.status === 'done' || now.status === 'failed') return now;
  await new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() { clearTimeout(t); const l = waiters.get(String(id)) || []; waiters.set(String(id), l.filter((f) => f !== done)); resolve(); }
    (waiters.get(String(id)) || waiters.set(String(id), []).get(String(id))).push(done);
    if (store.enabled) {
      // It may be done by another copy: look now and then.
      const look = setInterval(async () => { const j = await get(id).catch(() => null); if (!j || j.status === 'done' || j.status === 'failed') { clearInterval(look); done(); } }, 250);
      setTimeout(() => clearInterval(look), ms + 10);
    }
  });
  return get(id);
}
function finished(id) { for (const f of waiters.get(String(id)) || []) f(); waiters.delete(String(id)); }

// ---------- doing the jobs ----------
async function claim() {
  if (store.enabled) {
    return (await store.query(`UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_by = $1, locked_until = now() + make_interval(secs => $2), started_at = now()
      WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_at <= now() ORDER BY run_at, id FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING *`, [cluster.ID, LEASE_S])).rows[0] || null;
  }
  const now = Date.now();
  const j = mem.rows.filter((x) => x.status === 'queued' && +x.run_at <= now).sort((a, b) => a.run_at - b.run_at || a.id - b.id)[0];
  if (j) Object.assign(j, { status: 'running', attempts: j.attempts + 1, locked_by: cluster.ID, locked_until: new Date(now + LEASE_S * 1000), started_at: new Date() });
  return j || null;
}
const backoff = (attempts) => Math.min(3600, 10 * 2 ** (attempts - 1)); // seconds: 10, 20, 40, ... up to an hour

async function finish(j, ok, value) {
  const text = ok ? JSON.stringify(value === undefined ? null : value) : null;
  const err = ok ? null : String(value && value.message || value).slice(0, 1000);
  const again = !ok && j.attempts < j.max_attempts;
  if (store.enabled) {
    // (locked_by stays on a finished job: which copy did it.)
    if (ok) await store.query(`UPDATE jobs SET status = 'done', result = $2::jsonb, error = NULL, finished_at = now(), locked_until = NULL WHERE id = $1`, [j.id, text]);
    else if (again) await store.query(`UPDATE jobs SET status = 'queued', error = $2, run_at = now() + make_interval(secs => $3), locked_by = NULL, locked_until = NULL WHERE id = $1`, [j.id, err, backoff(j.attempts)]);
    else await store.query(`UPDATE jobs SET status = 'failed', error = $2, finished_at = now(), locked_until = NULL WHERE id = $1`, [j.id, err]);
  } else {
    if (ok) Object.assign(j, { status: 'done', result: value === undefined ? null : JSON.parse(text), error: null, finished_at: new Date() });
    else if (again) Object.assign(j, { status: 'queued', error: err, run_at: new Date(Date.now() + backoff(j.attempts) * 1000), locked_by: null });
    else Object.assign(j, { status: 'failed', error: err, finished_at: new Date() });
    if (again) setTimeout(wake, backoff(j.attempts) * 1000 + 5).unref();
  }
  if (!ok) console.error(`Job ${j.id} (${j.kind}) ${again ? `failed, trying again in ${backoff(j.attempts)} s` : 'failed for good'}: ${err}`);
  if (ok || !again) finished(j.id);
}

async function runOne(j) {
  const k = kinds.get(j.kind);
  if (!k) return finish(j, false, new Error('Unknown job: ' + j.kind));
  try {
    const payload = typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload;
    // Jobs that change the app's data take the write lock (like any request that changes data).
    const out = await (k.exclusive ? store.exclusive(() => k.run(payload, pub(j))) : k.run(payload, pub(j)));
    await finish(j, true, out);
  } catch (e) {
    await finish(j, false, e).catch((x) => console.error('Could not record a job result:', x.message));
  }
}

/** Take and do jobs until there are none ready (up to WORKERS at once). */
async function drain() {
  while (running && busy < WORKERS) {
    let j;
    try { j = await claim(); } catch (e) { console.error('Could not take a job:', e.message); return; }
    if (!j) return;
    busy++;
    runOne(j).finally(() => { busy--; wake(); });
  }
}
function wake() {
  if (!running || wakeTimer) return;
  wakeTimer = store.outside(() => setTimeout(() => { wakeTimer = null; drain(); }, 0));
}

/** Jobs left "running" by a copy that stopped go back in the queue; old finished jobs go. (The leader does this.) */
async function tidy() {
  if (store.enabled) {
    const back = await store.query(`UPDATE jobs SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
      error = coalesce(error, 'The copy doing it stopped'), locked_by = NULL, locked_until = NULL,
      finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END
      WHERE status = 'running' AND locked_until < now() RETURNING id`);
    await store.query(`DELETE FROM jobs WHERE status IN ('done', 'failed') AND finished_at < now() - make_interval(days => $1)`, [KEEP_DAYS]);
    if (back.rows.length) { console.log(`${back.rows.length} job(s) put back in the queue (the copy doing them stopped).`); await cluster.notify('supply_jobs', '').catch(() => {}); }
    return back.rows.length;
  }
  const cut = Date.now() - KEEP_DAYS * 86400e3;
  mem.rows = mem.rows.filter((j) => !(j.finished_at && +j.finished_at < cut));
  return 0;
}

function start() {
  if (running) return;
  running = true;
  cluster.on('supply_jobs', () => wake());
  pollTimer = setInterval(wake, POLL_MS); // jobs set for later, and any notice missed
  pollTimer.unref();
  wake();
}
function stop() { running = false; clearInterval(pollTimer); clearTimeout(wakeTimer); }
const idle = () => busy === 0;

module.exports = { define, enqueue, get, list, retry, wait, start, stop, tidy, idle, _mem: mem };
