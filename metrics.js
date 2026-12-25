'use strict';
/**
 * How long API requests take, per route, so the slow ones (and the businesses that get them)
 * can be seen: p50 (typical), p95 (1 in 20 is slower) and p99 (1 in 100), over the last hour
 * and the last 24 hours, plus the slowest single requests of the last day.
 *
 * Kept in memory (it starts again when the app restarts), small and fixed in size: at most
 * 2,000 timings per route, and the 25 slowest requests.
 */
const PER_ROUTE = 2000;
const DAY = 24 * 3600e3, HOUR = 3600e3;
const routes = new Map(); // "GET /api/board" -> { t: Float64Array(at), ms: Float32Array, n, next, errors }
const slowest = [];       // [{ route, ms, status, at, business }] the 25 slowest of the last day

/** "/api/admin/receipts/abc123/photo" -> "/api/admin/receipts/:id/photo" (so ids don't make new routes). */
function routeOf(pathname) {
  return pathname.split('/').map((seg, i) => (i > 1 && (/\d/.test(seg) && seg.length > 3 || seg.length > 24) ? ':id' : seg)).join('/');
}

function record(method, pathname, ms, status, business, now = Date.now()) {
  const key = method + ' ' + routeOf(pathname);
  let r = routes.get(key);
  if (!r) { if (routes.size > 300) return; routes.set(key, r = { t: new Float64Array(PER_ROUTE), ms: new Float32Array(PER_ROUTE), n: 0, next: 0, errors: [] }); }
  r.t[r.next] = now; r.ms[r.next] = ms; r.next = (r.next + 1) % PER_ROUTE; r.n = Math.min(PER_ROUTE, r.n + 1);
  if (status >= 500) { r.errors.push(now); if (r.errors.length > 500) r.errors.shift(); }
  // The slowest requests of the last day.
  const cut = now - DAY;
  while (slowest.length && slowest[slowest.length - 1].at < cut) slowest.pop(); // (cheap; also filtered when read)
  if (slowest.length < 25 || ms > slowest[slowest.length - 1].ms) {
    slowest.push({ route: key, ms: Math.round(ms), status, at: now, business: business || null });
    slowest.sort((a, b) => b.ms - a.ms);
    if (slowest.length > 25) slowest.length = 25;
  }
}

/** The value below which p% of the (sorted) timings fall. */
function pct(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[i] * 10) / 10;
}

function stats(windowMs, now = Date.now(), src = routes) {
  const out = [];
  for (const [route, r] of src) {
    const xs = [];
    for (let i = 0; i < r.n; i++) if (r.t[i] >= now - windowMs) xs.push(r.ms[i]);
    if (!xs.length) continue;
    xs.sort((a, b) => a - b);
    out.push({ route, count: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), p99: pct(xs, 99), max: Math.round(xs[xs.length - 1]),
      errors: r.errors.filter((t) => t >= now - windowMs).length });
  }
  return out.sort((a, b) => b.p95 - a.p95);
}

/** Everything the platform page shows. */
function report(now = Date.now(), src = routes, slow = slowest, since = started) {
  const all = (w) => {
    const xs = [];
    for (const r of src.values()) for (let i = 0; i < r.n; i++) if (r.t[i] >= now - w) xs.push(r.ms[i]);
    xs.sort((a, b) => a - b);
    return { count: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), p99: pct(xs, 99) };
  };
  return { since, hour: { overall: all(HOUR), routes: stats(HOUR, now, src) }, day: { overall: all(DAY), routes: stats(DAY, now, src) },
    slowest: slow.filter((s) => s.at >= now - DAY).map((s) => ({ ...s, at: new Date(s.at).toISOString() })) };
}

/**
 * This copy's timings of the last day, small enough to share (several copies of the app each
 * write theirs to the database, so the platform page can show them all together).
 */
function snapshot(now = Date.now()) {
  const out = {};
  for (const [route, r] of routes) {
    const t = [], ms = [];
    for (let i = 0; i < r.n; i++) if (r.t[i] >= now - DAY) { t.push(Math.round(r.t[i] / 1000)); ms.push(Math.round(r.ms[i] * 10) / 10); }
    if (t.length) out[route] = { t, ms, errors: r.errors.filter((x) => x >= now - DAY).map((x) => Math.round(x / 1000)) };
  }
  return { since: started, routes: out, slowest: slowest.filter((x) => x.at >= now - DAY) };
}
/** One report from several copies' snapshots: their timings together, as if from one. */
function combine(snaps, now = Date.now()) {
  const src = new Map();
  let slow = [], since = null;
  for (const sn of snaps) {
    if (!sn || !sn.routes) continue;
    if (!since || sn.since < since) since = sn.since;
    for (const [route, x] of Object.entries(sn.routes)) {
      const r = src.get(route) || { t: [], ms: [], n: 0, errors: [] };
      for (let i = 0; i < x.t.length; i++) { r.t.push(x.t[i] * 1000); r.ms.push(x.ms[i]); }
      r.n = r.t.length; r.errors.push(...(x.errors || []).map((e) => e * 1000));
      src.set(route, r);
    }
    slow.push(...(sn.slowest || []));
  }
  slow = slow.sort((a, b) => b.ms - a.ms).slice(0, 25);
  return report(now, src, slow, since || started);
}
const started = new Date().toISOString();
const reset = () => { routes.clear(); slowest.length = 0; };

module.exports = { record, report, routeOf, pct, reset, snapshot, combine };
