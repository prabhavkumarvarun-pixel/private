// Service worker: shows the order-day reminder. The push carries no message; this asks
// the server what to say, so the text is always current (time left, items on the list).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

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
