'use strict';
// Rate limiting: a flood from one address is told to slow down (429 + Retry-After); others aren't affected.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-rl-'));
process.env.RATE_LIMIT_WRITE = '20'; process.env.RATE_LIMIT_READ = '40';
const { createServer } = require('./server');
const ratelimit = require('./ratelimit');

(async () => {
  // The bucket itself: a burst is fine, a flood is not, and it refills with time.
  const t0 = 1e12;
  let ok = 0; for (let i = 0; i < 30; i++) if (!ratelimit.take('write', '203.0.113.9', t0)) ok++;
  assert.strictEqual(ok, 10, 'a burst of half a minute’s worth (at least 10)');
  const wait = ratelimit.take('write', '203.0.113.9', t0);
  assert.ok(wait >= 1 && wait <= 3, 'says how long to wait: ' + wait);
  assert.strictEqual(ratelimit.take('write', '203.0.113.9', t0 + 3000), null, 'and after waiting it may go again');
  assert.strictEqual(ratelimit.take('write', '198.51.100.7', t0), null, 'another address is not affected');
  assert.strictEqual(ratelimit.take('read', '203.0.113.9', t0), null, 'reads have their own allowance');
  assert.strictEqual(ratelimit.take('write', '127.0.0.1', t0), null, 'this machine itself is not limited');
  assert.strictEqual(ratelimit.kindOf('GET', '/api/board'), 'read');
  assert.strictEqual(ratelimit.kindOf('POST', '/api/board'), 'write');
  assert.strictEqual(ratelimit.kindOf('GET', '/admin'), 'page');

  // Through the server: the address is the one Railway's proxy adds last (can't be faked by the sender).
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (ip, fake = '') => fetch(base + '/api/config', { headers: { 'X-Forwarded-For': (fake ? fake + ', ' : '') + ip } });
  try {
    const codes = [];
    for (let i = 0; i < 26; i++) codes.push((await get('192.0.2.50')).status);
    assert.deepStrictEqual(codes.slice(0, 20), Array(20).fill(200), 'normal use goes through');
    const r = await get('192.0.2.50');
    assert.strictEqual(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    assert.match((await r.json()).error, /Too many requests\. Please wait \d+ seconds?/);
    // Pretending to be someone else in the header doesn't help: the proxy's last address counts.
    assert.strictEqual((await get('192.0.2.50', '10.9.8.7')).status, 429);
    assert.strictEqual((await get('192.0.2.51')).status, 200, 'other visitors carry on');
    assert.strictEqual((await fetch(base + '/healthz', { headers: { 'X-Forwarded-For': '192.0.2.50' } })).status, 200, 'the health check is never limited');
    console.log('All rate limit tests passed');
  } finally { server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
