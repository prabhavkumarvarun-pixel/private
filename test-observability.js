'use strict';
// Logs, request ids, timings and page-error reports.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-obs-'));
const log = require('./log');
const metrics = require('./metrics');

(async () => {
  // ---- what gets written down, and what never does ----
  const lines = [];
  const restore = log._sink((level, line) => lines.push([level, line]));
  log.info('Signed in kim@example.com', { password: 'hunter2', cookie: 'sl_owner=abc', nested: { apiKey: 'k', hash: '$argon2id$x', ok: 1 }, who: 'ana@example.org' });
  log.error(new Error('Broke for bob@example.com'));
  log.withContext({ request_id: 'r123', route: '/api/board' }, () => { log.set({ business: 'b1' }); log.warn('Inside a request'); });
  restore();
  const all = lines.map((l) => l[1]).join('\n');
  for (const s of ['hunter2', 'sl_owner=abc', '$argon2id$x', '@example.']) assert.ok(!all.includes(s), 'never logged: ' + s);
  assert.match(all, /Signed in \[email\]/);
  assert.match(all, /password=\[hidden\]/);
  assert.match(all, /"ok":1/, 'ordinary fields are kept');
  assert.match(lines[1][1], /Broke for \[email\]\n.*Error: Broke/s, 'errors carry their stack');
  assert.strictEqual(lines[1][0], 'error');
  assert.match(lines[2][1], /Inside a request request_id=r123 route=\/api\/board business=b1/, 'request details on every line');

  // JSON lines (as on Railway)
  const child = require('child_process').spawnSync(process.execPath, ['-e', "process.env.LOG_FORMAT='json'; const l=require('./log'); l.install(); console.log('hello', {a:1}); console.error(new Error('bad'))"], { encoding: 'utf8' });
  const outs = (child.stdout + child.stderr).trim().split('\n').map((x) => JSON.parse(x));
  assert.deepStrictEqual([outs[0].level, outs[0].msg], ['info', 'hello { a: 1 }']);
  assert.ok(outs[0].time && !Number.isNaN(Date.parse(outs[0].time)));
  assert.strictEqual(outs[1].level, 'error'); assert.match(outs[1].err.stack, /Error: bad/);

  // ---- p50/p95/p99 ----
  metrics.reset();
  for (let i = 1; i <= 100; i++) metrics.record('GET', '/api/board', i, 200, 'b1');
  metrics.record('POST', '/api/admin/receipts/abc12345/photo', 2500, 500, 'b2');
  const rep = metrics.report();
  const board = rep.hour.routes.find((r) => r.route === 'GET /api/board');
  assert.deepStrictEqual([board.count, board.p50, board.p95, board.p99, board.max], [100, 50, 95, 99, 100]);
  const photo = rep.hour.routes.find((r) => r.route === 'POST /api/admin/receipts/:id/photo');
  assert.ok(photo && photo.errors === 1, 'ids are folded into one route; errors counted');
  assert.strictEqual(rep.hour.routes[0].route, photo.route, 'slowest first');
  assert.deepStrictEqual([rep.slowest[0].ms, rep.slowest[0].business], [2500, 'b2']);
  assert.strictEqual(rep.slowest.length, 25, 'only the 25 slowest kept');

  // ---- through the server ----
  const { createServer } = require('./server');
  metrics.reset();
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(base + '/api/config');
    assert.match(r.headers.get('x-request-id'), /^[0-9a-f]{16}$/, 'every answer has a request id');
    assert.strictEqual((await fetch(base + '/api/config', { headers: { 'X-Request-Id': 'abc-123' } })).headers.get('x-request-id'), 'abc-123', 'Railway’s id is kept');
    assert.ok(metrics.report().hour.routes.some((x) => x.route === 'GET /api/config' && x.count === 2), 'timed');
    assert.strictEqual((await fetch(base + '/api/platform/latency')).status, 401, 'speed figures are for the platform only');
    const got = []; const back = log._sink((lv, line) => got.push(line));
    const ce = await fetch(base + '/api/client-error', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ page: '/admin', message: 'x is not a function', line: 12 }) });
    assert.strictEqual(ce.status, 204, 'page errors are taken');
    back();
    assert.ok(got.some((l) => /Error in the page .*page=\/admin message=x is not a function .*line=12/.test(l)), 'and written to the log: ' + got.join(' | '));
    console.log('All logging and timing tests passed');
  } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
