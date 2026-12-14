/**
 * Session timeout on the page: watches for taps, typing and scrolling, warns a
 * minute before the time runs out, then calls onTimeout. Activity in another tab
 * of the same app counts too (shared through localStorage).
 *
 *   const t = IdleTimer({ name: 'staff', minutes: 480, onTimeout, onKeepAlive });
 *   t.stop();
 *
 * onKeepAlive runs at most every few minutes while the person is active, so the
 * server can push its own timeout back too.
 */
(function () {
  'use strict';
  function fmtLeft(s) { s = Math.max(0, Math.ceil(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }

  window.IdleTimer = function ({ name, minutes, warnSeconds = 60, onTimeout, onKeepAlive, keepAliveMs = 4 * 60 * 1000, label = 'signed out' }) {
    const KEY = 'idle-last:' + name;
    const limit = minutes * 60 * 1000;
    const warnAt = Math.max(limit - warnSeconds * 1000, limit / 2);
    let last = Date.now(), lastSaved = 0, lastPing = Date.now(), stopped = false, bar = null;
    localStorage.setItem(KEY, String(last));

    function lastActive() { return Math.max(last, Number(localStorage.getItem(KEY)) || 0); }
    function activity() {
      if (stopped) return;
      const now = Date.now();
      last = now;
      if (now - lastSaved > 5000) { lastSaved = now; try { localStorage.setItem(KEY, String(now)); } catch {} }
      if (bar) hideWarning();
      if (onKeepAlive && now - lastPing > keepAliveMs) { lastPing = now; Promise.resolve().then(onKeepAlive).catch(() => {}); }
    }
    function showWarning(leftMs) {
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'idle-warn'; bar.setAttribute('role', 'alertdialog'); bar.setAttribute('aria-live', 'assertive');
        const txt = document.createElement('span'); txt.className = 'idle-txt';
        const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'idle-stay'; btn.textContent = 'I\'m still here';
        btn.addEventListener('click', () => { lastPing = 0; activity(); });
        bar.append(document.createTextNode('⏳ '), txt, btn);
        document.body.append(bar);
        btn.focus({ preventScroll: true });
      }
      bar.querySelector('.idle-txt').textContent = `Still there? You'll be ${label} in ${fmtLeft(leftMs / 1000)} to keep things safe.`;
    }
    function hideWarning() { bar?.remove(); bar = null; }
    function check() {
      if (stopped) return;
      const idle = Date.now() - lastActive();
      if (idle >= limit) { stop(); onTimeout(); return; }
      if (idle >= warnAt) showWarning(limit - idle); else if (bar) hideWarning();
    }

    // The warning bar itself must not count as "activity" except its button.
    const evts = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'];
    const onEvt = (e) => { if (bar && bar.contains(e.target) ) return; activity(); };
    let moveT = 0;
    const onMove = () => { const n = Date.now(); if (n - moveT > 2000) { moveT = n; if (!bar) activity(); } };
    const onVis = () => { if (document.visibilityState === 'visible') check(); };
    const onStore = (e) => { if (e.key === KEY && bar) check(); };
    evts.forEach((t) => addEventListener(t, onEvt, { passive: true, capture: true }));
    addEventListener('mousemove', onMove, { passive: true });
    document.addEventListener('visibilitychange', onVis);
    addEventListener('storage', onStore);
    const iv = setInterval(check, 1000);

    function stop() {
      stopped = true; clearInterval(iv); hideWarning();
      evts.forEach((t) => removeEventListener(t, onEvt, { capture: true }));
      removeEventListener('mousemove', onMove); document.removeEventListener('visibilitychange', onVis); removeEventListener('storage', onStore);
    }
    return { stop, poke: activity };
  };

  /** "8 hours", "15 minutes", "1 hour 30 minutes" */
  window.IdleTimer.describe = function (min) {
    const h = Math.floor(min / 60), m = Math.round(min % 60);
    const part = (n, w) => n ? `${n} ${w}${n === 1 ? '' : 's'}` : '';
    return [part(h, 'hour'), part(m, 'minute')].filter(Boolean).join(' ') || 'a while';
  };
})();
