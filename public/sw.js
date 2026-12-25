// Service worker:
// 1. Lets the staff app open and show the last board without internet (walk-in coolers,
//    basements). Always asks the network first, so nothing is ever out of date when online.
// 2. Shows the order-day reminder. The push carries no message; this asks the server what
//    to say, so the text is always current (time left, items on the list).
const CACHE = 'supply-offline-v10';
const SHELL = ['/style.css', '/idle.js', '/appnav.js', '/theme.js', '/native.js', '/icon.svg', '/manifest.webmanifest'];
// Only the staff app's own reads are kept. Never the admin portal, sign-in or anything that changes data.
const KEEP_API = /^\/api\/(config|me|restaurants|catalog|board|my-lists|suppliers|home)$/;

self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const p = url.pathname;
  const page = req.mode === 'navigate' && !p.startsWith('/admin') && !p.startsWith('/auth');
  const keep = page || SHELL.includes(p) || KEEP_API.test(p);
  if (!keep) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(req);
      if (res.ok && !res.redirected) cache.put(req, res.clone()).catch(() => {});
      return res;
    } catch (err) {
      // Offline: the last copy seen (for a page, any copy of it), marked so the app can say so.
      // (API answers only for exactly the same question: never another restaurant's or week's board.)
      const hit = await cache.match(req) || (page ? await cache.match(req, { ignoreSearch: true }) : null);
      if (!hit) throw err;
      const headers = new Headers(hit.headers); headers.set('X-Offline-Copy', '1');
      return new Response(await hit.blob(), { status: hit.status, statusText: hit.statusText, headers });
    }
  })());
});

self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let msg = { title: 'Supply list', body: 'Order day is coming up. Add anything that is running low.', url: '/' };
    try {
      const sub = await self.registration.pushManager.getSubscription();
      const r = await fetch('/api/push/message?endpoint=' + encodeURIComponent(sub ? sub.endpoint : ''), { cache: 'no-store' });
      if (r.ok) msg = await r.json();
    } catch (err) { /* show the general reminder */ }
    await self.registration.showNotification(msg.title, { body: msg.body, icon: '/icon.svg', badge: '/icon.svg', tag: 'order-reminder', renotify: true, data: { url: msg.url } });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) if (new URL(w.url).pathname === url && 'focus' in w) return w.focus();
    return self.clients.openWindow(url);
  })());
});
