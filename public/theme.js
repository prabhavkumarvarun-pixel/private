/* Light or dark: "auto" follows the phone or computer, or the person picks one.
   The choice is kept on this device. Loaded in <head> so the page never flashes the wrong colours. */
(function () {
  // Inside the phone app (Capacitor), mark the page before it draws, so app-only styles apply at once.
  // The app adds "SupplyListApp" to its browser name (capacitor.config.json appendUserAgent),
  // so this works even before, or without, Capacitor's own script on the page.
  try { if (/SupplyListApp/.test(navigator.userAgent) || (window.Capacitor && Capacitor.isNativePlatform && Capacitor.isNativePlatform())) document.documentElement.classList.add('in-app'); } catch {}
  // Phone app: a welcome screen (logo + "Good morning, Asha 👋") drawn by CSS from the very
  // first frame, on the start page and the board. It covers sign-in → board as one smooth step
  // and fades away when the board is ready (appSplash.done()), instead of showing pages load.
  const root = document.documentElement;
  const hello = () => {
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
