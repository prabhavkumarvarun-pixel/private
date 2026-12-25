'use strict';
// Time limits: a slow request gets a 503 instead of hanging; stuck connections are cut off.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-to-'));
process.env.REQUEST_TIMEOUT_MS = '300';
const { createServer } = require('./server');

(async () => {
  const server = createServer();
  assert.strictEqual(server.headersTimeout, 20000);
  assert.strictEqual(server.requestTimeout, 120000);
  assert.ok(server.keepAliveTimeout > 60000, 'longer than the proxy keeps idle connections');
  server.listen(0); await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Health check (Railway only sends traffic to a new version once this says ok).
    const h = await fetch(base + '/healthz');
    assert.strictEqual(h.status, 200); assert.deepStrictEqual(await h.json(), { ok: true });
    assert.strictEqual(h.headers.get('cache-control'), 'no-store');
    // A normal request still answers quickly.
    assert.strictEqual((await fetch(base + '/api/config')).status, 200);
    // A POST whose body never finishes: the server stops waiting and answers 503 within the limit.
    const http = require('http');
    const t = Date.now();
    const status = await new Promise((resolve, reject) => {
      const r = http.request(base + '/api/board', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': '100' } }, (res) => resolve(res.statusCode));
      r.on('error', reject); r.write('{"a":'); // and then nothing more
    });
    assert.strictEqual(status, 503, 'answered instead of hanging');
    assert.ok(Date.now() - t < 2000, 'within the limit');
    console.log('All timeout limit tests passed');
  } finally { server.close(); server.closeAllConnections?.(); }
})().catch((e) => { console.error(e); process.exit(1); });
