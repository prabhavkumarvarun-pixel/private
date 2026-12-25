'use strict';
// Two copies of the app on one PostgreSQL database, as on Railway with 2 replicas behind its
// load balancer: any copy can answer any request. Signed in on one, signed in on the other;
// a change made on one is seen on the other; changes made on both at once are all kept; one
// copy runs the scheduled work, and when it stops the other takes over; background jobs.
// Starts a throwaway PostgreSQL server; skipped when PostgreSQL isn't installed here.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

function findBin(name) {
  const dirs = [...(process.env.PATH || '').split(':')];
  try { for (const v of fs.readdirSync('/usr/lib/postgresql').sort().reverse()) dirs.unshift(`/usr/lib/postgresql/${v}/bin`); } catch {}
  for (const d of dirs) { const f = path.join(d, name); if (fs.existsSync(f)) return f; }
  return null;
}
const initdb = findBin('initdb'), pgCtl = findBin('pg_ctl');
if (!initdb || !pgCtl) { console.log('Several-copies tests skipped (PostgreSQL is not installed here)'); process.exit(0); }
let pgModule;
try { pgModule = require('pg'); } catch { console.log('Several-copies tests skipped (run npm install first)'); process.exit(0); }

const asRoot = process.getuid && process.getuid() === 0;
const run = (bin, args) => execFileSync(asRoot ? 'runuser' : bin, asRoot ? ['-u', 'postgres', '--', bin, ...args] : args, { stdio: 'pipe' });
const pgPort = 57000 + Math.floor(Math.random() * 2000);
const pgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-pgc-'));
if (asRoot) execFileSync('chown', ['-R', 'postgres', pgDir]);
const DATABASE_URL = `postgres://postgres@127.0.0.1:${pgPort}/postgres`;

let port = 7400 + Math.floor(Math.random() * 500); // (fetch refuses some ports, e.g. 6665-6669)
const CLEAN = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(TEST_ACCOUNT|NO_TEST_ACCOUNT|KEEP_V1|ADMIN_PIN|REQUIRE_LOGIN|STAFF_CODE|OKTA_|V1_BUSINESS_ID|PORT|DATA_DIR|DATABASE_URL|PLATFORM_ADMINS)/.test(k)));
function start(name) {
  const p = ++port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-copy-'));
  const child = spawn(process.execPath, ['server.js'], { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...CLEAN, PLATFORM_ADMINS: 'boss@example.com', DATABASE_URL, PORT: String(p), DATA_DIR: dataDir, RAILWAY_REPLICA_ID: name, CLUSTER_POLL_MS: '500', LEADER_RETRY_MS: '500', JOB_POLL_MS: '500' } });
  let log = '';
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`copy ${name} did not start:\n${log}`)), 30000);
    const on = (d) => {
      log += d;
      if (log.includes('Platform page') && /Platform setup code/.test(log)) {
        clearTimeout(t);
        resolve({ name, base: `http://127.0.0.1:${p}`, log: () => log, child,
          stop: (sig = 'SIGTERM') => new Promise((r) => { if (child.exitCode !== null || child.signalCode) return r(); child.once('exit', r); child.kill(sig); }) });
      }
    };
    child.stdout.on('data', on); child.stderr.on('data', on);
    child.once('exit', (c) => { clearTimeout(t); reject(new Error(`copy ${name} exited (${c}):\n${log}`)); });
  });
}
let ip = 0;
const call = async (base, p, { method = 'GET', body, cookie, headers = {}, from } = {}) => {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': from || `10.3.0.${++ip % 250}`, ...(cookie && { cookie }), ...headers }, body: body && JSON.stringify(body) });
  const set = (r.headers.getSetCookie?.() || [])[0];
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, body: json, cookie: set && set.split(';')[0], rev: Number(r.headers.get('x-data-rev')) || 0 };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('Timed out waiting: ' + what); await sleep(100); }
}
const leaderLine = /This copy \(([^)]+)\) now runs the scheduled work/;

(async () => {
  run(initdb, ['-D', pgDir, '-A', 'trust', '-U', 'postgres', '--no-sync']);
  run(pgCtl, ['-D', pgDir, '-o', `-p ${pgPort} -k ${pgDir} -c listen_addresses=127.0.0.1 -c fsync=off`, '-l', path.join(pgDir, 'log'), '-w', 'start']);
  const sql = new pgModule.Client({ connectionString: DATABASE_URL });
  const copies = [];
  try {
    await sql.connect();
    // Both start at the same moment (as Railway does): the tables are made once, without errors.
    const [A, B] = await Promise.all([start('copy-a'), start('copy-b')]);
    copies.push(A, B);
    const step = (s) => console.log('  · ' + s);
    step('two copies started together on one empty database');

    // ---- exactly one copy runs the scheduled work ----
    await until('a leader', () => A.log().match(leaderLine) || B.log().match(leaderLine));
    await sleep(800);
    const leaders = [A, B].filter((c) => leaderLine.test(c.log()));
    assert.strictEqual(leaders.length, 1, 'one leader, not two');
    const [lead, other] = leaderLine.test(A.log()) ? [A, B] : [B, A];
    step(`one copy runs the scheduled work (${lead.name})`);

    // ---- signed in on one copy, signed in on the other ----
    const reg = await call(A.base, '/api/owner/register', { method: 'POST', body: { type: 'commercial', businessName: 'Twin Kitchen', firstName: 'Maya', lastName: 'Rao', email: 'maya@example.com', password: 'Tamarind#Curry2027' } });
    assert.strictEqual(reg.status, 200, JSON.stringify(reg.body));
    const owner = reg.cookie, biz = reg.body.business;
    const me = await call(B.base, '/api/owner/me', { cookie: owner, headers: { 'X-Min-Rev': String(reg.rev) } });
    assert.strictEqual(me.body.owner?.email, 'maya@example.com', 'registered on A, signed in on B');
    const staff = await call(B.base, '/api/account/register', { method: 'POST', body: { businessId: biz.code, name: 'Ravi Kumar', username: 'ravi', password: 'curry-leaves-9' } });
    assert.strictEqual(staff.status, 200, JSON.stringify(staff.body));
    const st = await call(A.base, '/api/account/login', { method: 'POST', body: { username: 'ravi', password: 'curry-leaves-9' } });
    assert.strictEqual(st.status, 200, 'staff who joined on B sign in on A');
    step('an owner registered on one copy is signed in on the other; staff too');

    // ---- a change on one copy is seen on the other, at once ----
    for (let i = 0; i < 8; i++) {
      const [w, rd] = i % 2 ? [A, B] : [B, A];
      const add = await call(w.base, '/api/admin/items', { method: 'POST', cookie: owner, body: { name: `Quick item ${i}`, category: 'Produce' } });
      assert.ok(add.status < 300 && add.rev > 0, JSON.stringify(add.body));
      // The page sends back the change it saw (X-Min-Rev): the other copy has it before answering.
      const list = await call(rd.base, '/api/admin/items', { cookie: owner, headers: { 'X-Min-Rev': String(add.rev) } });
      assert.ok(list.body.items.some((x) => x.name === `Quick item ${i}`), `made on ${w.name}, seen on ${rd.name} straight after`);
      assert.ok(list.rev >= add.rev);
    }
    // And without being told, within a moment (PostgreSQL tells the other copy).
    const lone = await call(A.base, '/api/admin/items', { method: 'POST', cookie: owner, body: { name: 'Told by notice', category: 'Produce' } });
    assert.ok(lone.status < 300);
    await until('B to have it', async () => (await call(B.base, '/api/admin/items', { cookie: owner })).body.items.some((x) => x.name === 'Told by notice'), 3000);
    step('a change made on one copy is seen on the other straight away');

    // ---- changes on both copies at the same moment: none lost ----
    const N = 25;
    const t0 = Date.now();
    const results = await Promise.all([...Array(N * 2)].map((_, i) => call(i % 2 ? A.base : B.base, '/api/admin/items', { method: 'POST', cookie: owner, body: { name: `Parallel ${i}`, category: 'Dry goods' } })));
    assert.ok(results.every((r) => r.status < 300), JSON.stringify(results.find((r) => r.status >= 300)?.body));
    const maxRev = Math.max(...results.map((r) => r.rev));
    for (const c of [A, B]) {
      const names = (await call(c.base, '/api/admin/items', { cookie: owner, headers: { 'X-Min-Rev': String(maxRev) } })).body.items.map((x) => x.name);
      for (let i = 0; i < N * 2; i++) assert.ok(names.includes(`Parallel ${i}`), `Parallel ${i} kept, seen on ${c.name}`);
    }
    const saved = (await sql.query("SELECT value FROM app_data WHERE key = 'items'")).rows[0].value.filter((x) => /^Parallel /.test(x.name));
    assert.strictEqual(saved.length, N * 2, 'all of them in the database');
    step(`${N * 2} items added on both copies at once: all ${N * 2} kept (${Date.now() - t0} ms in all)`);
    // Reads aren't held up by the lock: many at once, answered from memory.
    const t1 = Date.now();
    await Promise.all([...Array(200)].map((_, i) => call(i % 2 ? A.base : B.base, '/api/admin/items', { cookie: owner })));
    step(`200 reads at once on both copies: ${Date.now() - t1} ms in all`);

    // Staff on both copies adding to the same board at once.
    const items = (await call(A.base, '/api/admin/items', { cookie: owner })).body.items.filter((x) => /^Parallel /.test(x.name)).slice(0, 10);
    const week = (await call(A.base, `/api/config?r=${biz.id}`, { cookie: st.cookie })).body.nextWeek;
    const adds = await Promise.all(items.map((it, i) => call(i % 2 ? A.base : B.base, '/api/board', { method: 'POST', cookie: st.cookie, body: { restaurant: biz.id, week, employee: 'Ravi', lines: [{ itemId: it.id, qty: i + 1 }] } })));
    assert.ok(adds.every((r) => r.status < 300), JSON.stringify(adds.find((r) => r.status >= 300)?.body));
    const top = Math.max(...adds.map((r) => r.rev));
    for (const c of [A, B]) {
      const board = (await call(c.base, `/api/board?r=${biz.id}&week=${week}`, { cookie: st.cookie, headers: { 'X-Min-Rev': String(top) } })).body;
      for (const [i, it] of items.entries()) assert.ok(board.lines.some((l) => (l.itemId === it.id || l.key === it.id) && l.qty === i + 1), `board line ${it.name} kept, seen on ${c.name}: ${JSON.stringify(board.lines.slice(0, 2))}`);
      assert.strictEqual(board.lines.length, items.length);
    }
    step('10 staff changes to one board on both copies at once: all kept');

    // ---- wrong passwords are counted across copies ----
    for (let i = 0; i < 8; i++) {
      const r = await call(i % 2 ? A.base : B.base, '/api/owner/login', { method: 'POST', body: { email: 'maya@example.com', password: 'wrong-' + i }, from: '10.9.9.9' });
      assert.strictEqual(r.status, 401);
    }
    for (const c of [A, B]) assert.strictEqual((await call(c.base, '/api/owner/login', { method: 'POST', body: { email: 'maya@example.com', password: 'Tamarind#Curry2027' }, from: '10.9.9.9' })).status, 429, `locked out on ${c.name} too`);
    step('8 wrong passwords spread over both copies: locked out on both');

    // ---- logging out on one copy signs that sign-in out on the other ----
    const out = await call(B.base, '/api/account/logout', { method: 'POST', cookie: st.cookie, body: {} });
    assert.strictEqual(out.status, 200);
    const after = await call(A.base, '/api/me', { cookie: st.cookie, headers: { 'X-Min-Rev': String(out.rev) } });
    assert.ok(!after.body.user, 'logged out on B: the cookie no longer works on A');
    step('logged out on one copy: logged out on the other');

    // ---- the platform setup code from one copy's log works on the other ----
    const code = [...A.log().matchAll(/Platform setup code[^:]*: ([A-Z2-9]{4}-[A-Z2-9]{4})/g)].pop()[1];
    const ps = await call(B.base, '/api/platform/setup', { method: 'POST', body: { email: 'boss@example.com', password: 'Platform#Keeper2027', code } });
    assert.strictEqual(ps.status, 200, JSON.stringify(ps.body));
    const pc = ps.cookie;
    step("copy A's platform setup code works on copy B");

    // ---- background jobs: started on one copy, followed on the other ----
    const bj = await call(A.base, '/api/platform/backups', { method: 'POST', cookie: pc, body: {} });
    assert.strictEqual(bj.status, 202, JSON.stringify(bj.body));
    const done = await until('the backup job', async () => { const j = (await call(B.base, '/api/jobs/' + bj.body.job.id, { cookie: pc })).body.job; return j.status === 'done' && j; });
    assert.ok(done.result.id && done.worker, JSON.stringify(done));
    assert.ok((await call(B.base, '/api/platform/backups', { cookie: pc })).body.backups.some((b) => b.id === done.result.id));
    // Many at once: each done exactly once, shared between the copies.
    await Promise.all([...Array(6)].map((_, i) => call(i % 2 ? A.base : B.base, '/api/platform/backups', { method: 'POST', cookie: pc, body: {} })));
    await until('all backup jobs done', async () => (await call(A.base, '/api/platform/jobs', { cookie: pc })).body.counts.done >= 8);
    const jl = (await sql.query("SELECT status, count(*)::int AS n FROM jobs WHERE kind = 'backup' GROUP BY status")).rows;
    assert.deepStrictEqual(jl.map((r) => r.status), ['done']);
    assert.strictEqual((await sql.query("SELECT count(*)::int AS n FROM backups WHERE reason = 'manual'")).rows[0].n, 7, 'one backup per job, never two');
    step('background jobs: added on either copy, each done once, followed from either copy');

    // ---- the Speed tab sees both copies ----
    const cps = (await call(A.base, '/api/platform/copies', { cookie: pc })).body.copies;
    assert.strictEqual(cps.length, 2);
    assert.strictEqual(cps.filter((c) => c.leader).length, 1);
    const lat = (await call(B.base, '/api/platform/latency', { cookie: pc })).body;
    assert.strictEqual(lat.copies, 2, 'timings of both copies together');
    step('the platform page lists both copies and their timings together');

    // ---- the leader stops: the other takes over ----
    const before = other.log().length;
    await lead.stop();
    copies.splice(copies.indexOf(lead), 1);
    await until('the other copy to take over', () => leaderLine.test(other.log().slice(before)), 15000);
    assert.strictEqual((await call(other.base, '/api/admin/items', { cookie: owner })).body.items.filter((x) => /^Parallel /.test(x.name)).length, N * 2, 'nothing lost');
    const late = await call(other.base, '/api/admin/items', { method: 'POST', cookie: owner, body: { name: 'After the stop', category: 'Produce' } });
    assert.ok(late.status < 300, 'still takes changes');
    step(`${lead.name} stopped: ${other.name} took over the scheduled work, with every change`);

    // ---- a third copy started later has everything ----
    const C = await start('copy-c');
    copies.push(C);
    const cl = (await call(C.base, '/api/admin/items', { cookie: owner })).body.items.map((x) => x.name);
    assert.ok(cl.includes('After the stop') && cl.filter((x) => /^Parallel /.test(x)).length === N * 2);
    assert.ok(!leaderLine.test(C.log()), 'the new copy does not take over the scheduled work');
    step('a copy started later has all the data, and does not run the scheduled work');

    // ---- the leader crashes (killed, no goodbye): the new copy takes over ----
    const cBefore = C.log().length;
    await other.stop('SIGKILL');
    copies.splice(copies.indexOf(other), 1);
    await until('copy C to take over after a crash', () => leaderLine.test(C.log().slice(cBefore)), 20000);
    assert.ok((await call(C.base, '/api/admin/items', { method: 'POST', cookie: owner, body: { name: 'After the crash', category: 'Produce' } })).status < 300);
    assert.ok((await call(C.base, '/api/admin/items', { cookie: owner })).body.items.some((x) => x.name === 'After the stop'), 'nothing lost in the crash');
    step(`${other.name} crashed: copy-c took over, nothing lost`);

    console.log('All several-copies tests passed');
  } finally {
    for (const c of copies) await c.stop().catch(() => {});
    await sql.end().catch(() => {});
    try { run(pgCtl, ['-D', pgDir, '-m', 'immediate', 'stop']); } catch {}
  }
})().catch((e) => { console.error(e); process.exit(1); });
