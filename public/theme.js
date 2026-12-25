/* Light or dark: "auto" follows the phone or computer, or the person picks one.
   The choice is kept on this device. Loaded in <head> so the page never flashes the wrong colours. */
(function () {
  // Several copies of the server: after a change, the next request may reach another copy.
  // Each answer says which change it includes (X-Data-Rev); every API call says the newest one
  // this page has seen (X-Min-Rev), so whichever copy answers shows that change too.
  try {
    let rev = 0;
    try { rev = +sessionStorage.getItem('data-rev') || 0; } catch {}
    const plain = window.fetch.bind(window);
    window.fetch = async function (input, init) {
      const url = typeof input === 'string' ? input : input && input.url || '';
      if (!/^\/api\//.test(url.replace(location.origin, '')) || !rev) return note(await plain(input, init));
      const headers = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined));
      if (!headers.has('X-Min-Rev')) headers.set('X-Min-Rev', String(rev));
      return note(await plain(input, { ...(init || {}), headers }));
    };
    function note(res) {
      const r = +res.headers.get('X-Data-Rev') || 0;
      if (r > rev) { rev = r; try { sessionStorage.setItem('data-rev', String(r)); } catch {} }
      return res;
    }
  } catch {}
  // Slow work (a test reminder, a backup) runs in the background as a job: follow it until it
  // is done. Resolves with the job; rejects if it failed (with its error) or took too long.
  window.followJob = async function (job, { every = 800, within = 120000 } = {}) {
    const until = Date.now() + within;
    let j = job;
    while (j && (j.status === 'queued' || j.status === 'running')) {
      if (Date.now() > until) throw new Error('Still working on it in the background. Check again in a minute.');
      await new Promise((r) => setTimeout(r, every));
      const res = await fetch('/api/jobs/' + encodeURIComponent(j.id), { headers: { 'X-Background': '1' } });
      if (!res.ok) throw new Error('Could not check on it. Please try again.');
      j = (await res.json()).job;
    }
    if (j.status === 'failed') throw new Error(j.error || 'It did not work. Please try again.');
    return j;
  };
  // Inside the phone app (Capacitor), mark the page before it draws, so app-only styles apply at once.
  // The app adds "SupplyListApp" to its browser name (capacitor.config.json appendUserAgent),
  // so this works even before, or without, Capacitor's own script on the page.
  try { if (/SupplyListApp/.test(navigator.userAgent) || (window.Capacitor && Capacitor.isNativePlatform && Capacitor.isNativePlatform())) document.documentElement.classList.add('in-app'); } catch {}
  // Phone app: a welcome screen (logo + "Good morning, Asha 👋") drawn by CSS from the very
  // first frame, on the start page and the board. It covers sign-in → board as one smooth step
  // and fades away when the board is ready (appSplash.done()), instead of showing pages load.
  const root = document.documentElement;
  // Logging out (/?signout): the screen says so, and the name kept on this phone is forgotten
  // (so it never greets the person who just left).
  const leaving = /[?&]signout(=|&|$)/.test(location.search);
  if (leaving) { try { localStorage.removeItem('supply-first-name'); sessionStorage.removeItem('splash-at'); } catch {} }
  const hello = () => {
    if (leaving) return /[?&]timeout=/.test(location.search) ? 'Signed out' : 'Signing out…';
    let first = ''; try { first = (localStorage.getItem('supply-first-name') || '').trim(); } catch {}
    const h = new Date().getHours();
    return first ? `${h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'}, ${first} 👋` : 'Supply List';
  };
  let splashTimer = null;
  // Shown for at least MIN ms (counted across the page change from sign-in to the board),
  // so it reads as a welcome, not a flicker.
  const MIN = 800;
  const since = () => { try { const t = +sessionStorage.getItem('splash-at'); return t && Date.now() - t < 8000 ? t : 0; } catch { return 0; } };
  let shownAt = since() || Date.now();
  const splash = window.appSplash = {
    show(name) {
      if (!root.classList.contains('in-app')) return;
      if (name) { shownAt = Date.now(); try { sessionStorage.setItem('splash-at', String(shownAt)); } catch {} }
      if (name) { try { localStorage.setItem('supply-first-name', String(name).trim().split(/\s+/)[0]); } catch {} }
      root.dataset.hello = hello();
      root.classList.remove('app-ready'); root.classList.add('app-loading');
      clearTimeout(splashTimer); splashTimer = setTimeout(() => splash.done(), 10000); // never stuck
    },
    done() {
      clearTimeout(splashTimer);
      if (!root.classList.contains('app-loading') || root.classList.contains('app-ready')) return;
      const wait = Math.max(0, MIN - (Date.now() - shownAt));
      splashTimer = setTimeout(() => {
        try { sessionStorage.removeItem('splash-at'); } catch {}
        root.classList.add('app-ready');
        setTimeout(() => root.classList.remove('app-loading', 'app-ready'), 550);
      }, wait);
    },
  };
  if (root.classList.contains('in-app') && !/^\/(admin|platform|signed-out|auth)(\/|$|\.)/.test(location.pathname)) splash.show();
  const KEY = 'theme';
  const media = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;
  const choice = () => { try { const c = localStorage.getItem(KEY); return c === 'light' || c === 'dark' ? c : 'auto'; } catch { return 'auto'; } };
  const resolved = (c = choice()) => (c === 'auto' ? (media && media.matches ? 'dark' : 'light') : c);
  const listeners = new Set();
  function apply() {
    document.documentElement.dataset.theme = resolved();
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = resolved() === 'dark' ? '#111217' : '#eef0fb';
    listeners.forEach((fn) => fn());
  }
  function setTheme(c) {
    try { if (c === 'auto') localStorage.removeItem(KEY); else localStorage.setItem(KEY, c); } catch {}
    apply();
  }
  media?.addEventListener?.('change', () => { if (choice() === 'auto') apply(); });
  window.addEventListener('storage', (e) => { if (e.key === KEY) apply(); }); // another tab changed it
  apply();

  /** The switch: Auto / Light / Dark, as a small segmented control. */
  function themeSwitch({ compact = false } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'theme-switch' + (compact ? ' compact' : '');
    wrap.setAttribute('role', 'radiogroup');
    wrap.setAttribute('aria-label', 'Light or dark');
    const opts = [['auto', '🌗', 'Auto'], ['light', '☀️', 'Light'], ['dark', '🌙', 'Dark']];
    const btns = opts.map(([id, ico, label]) => {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.theme = id; b.setAttribute('role', 'radio');
      b.title = id === 'auto' ? 'Match this device' : label;
      b.innerHTML = `<span aria-hidden="true">${ico}</span><span class="ts-lbl">${label}</span>`;
      // Compact on a narrow screen shows only the current choice: tapping it moves to the next one.
      b.addEventListener('click', () => {
        const cycling = compact && b.classList.contains('on') && getComputedStyle(b.nextElementSibling || b.parentElement.firstElementChild).display === 'none';
        setTheme(cycling ? opts[(opts.findIndex(([x]) => x === id) + 1) % opts.length][0] : id);
      });
      wrap.append(b);
      return b;
    });
    const sync = () => btns.forEach((b) => { const on = b.dataset.theme === choice(); b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
    listeners.add(sync); sync();
    return wrap;
  }
  window.theme = { set: setTheme, choice, resolved, switch: themeSwitch };
})();

// Errors in the page are sent to the server's log (at most 5 per page, nothing personal), so a
// problem on someone's phone can be found and fixed without them having to report it.
(function () {
  var sent = 0;
  function report(message, source, line, stack) {
    if (sent++ >= 5 || !message) return;
    var body = JSON.stringify({ page: location.pathname, message: String(message).slice(0, 300), source: String(source || '').slice(0, 200), line: line || 0, stack: String(stack || '').slice(0, 1500) });
    try { if (!(navigator.sendBeacon && navigator.sendBeacon('/api/client-error', new Blob([body], { type: 'application/json' })))) fetch('/api/client-error', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }); } catch (e) {}
  }
  addEventListener('error', function (e) { if (e.message) report(e.message, e.filename, e.lineno, e.error && e.error.stack); });
  addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    // Lost connections and server refusals are shown to the person already; they're not bugs.
    if (r && (r.name === 'TypeError' || r.name === 'TimeoutError' || r.name === 'AbortError' || /connection|try again|sign in|signing you in/i.test(r.message || ''))) return;
    report(r && r.message || String(r), '', 0, r && r.stack);
  });
})();
