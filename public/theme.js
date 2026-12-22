/* Light or dark: "auto" follows the phone or computer, or the person picks one.
   The choice is kept on this device. Loaded in <head> so the page never flashes the wrong colours. */
(function () {
  // Inside the phone app (Capacitor), mark the page before it draws, so app-only styles apply at once.
  // The app adds "SupplyListApp" to its browser name (capacitor.config.json appendUserAgent),
  // so this works even before, or without, Capacitor's own script on the page.
  try { if (/SupplyListApp/.test(navigator.userAgent) || (window.Capacitor && Capacitor.isNativePlatform && Capacitor.isNativePlatform())) document.documentElement.classList.add('in-app'); } catch {}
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
