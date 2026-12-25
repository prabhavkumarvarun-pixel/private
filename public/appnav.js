'use strict';
// The phone layout: a floating bar of icons at the bottom and a row of underlined tabs at the top.
// Shown only on phones (style.css hides them on wider screens). Each page says what goes in them.
(() => {
  const P = {
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
    bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
    send: '<path d="M21 3 3 10.5l7 2.5 2.5 7z"/><path d="m21 3-11 10"/>',
    plus: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    cart: '<path d="M3 4h2l2.4 11h11l2-8H6.2"/><circle cx="9" cy="19.5" r="1.4"/><circle cx="17" cy="19.5" r="1.4"/>',
    money: '<rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.6"/><path d="M6 9.5v5M18 9.5v5"/>',
    box: '<path d="M3.5 7.5 12 3l8.5 4.5v9L12 21l-8.5-4.5z"/><path d="M3.5 7.5 12 12l8.5-4.5M12 12v9"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    home: '<path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z"/>',
    chart: '<path d="M5 20V11M10 20V5M15 20v-7M20 20v-4"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>',
    plusBig: '<path d="M12 5v14M5 12h14"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
  };
  const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${P[name] || ''}</svg>`;

  /**
   * items: [{ id, icon, label, onClick, primary }]
   * Returns { el, setActive(id), setBadge(id, n) }.
   */
  function bottomNav(items, label, fab) {
    const wrap = document.createElement('div');
    wrap.className = 'm-dock no-print';
    const nav = document.createElement('nav');
    nav.className = 'm-nav';
    nav.setAttribute('aria-label', label || 'Main');
    wrap.append(nav);
    // The round black + button next to the bar.
    if (fab) {
      const f = document.createElement('button');
      f.type = 'button'; f.className = 'm-fab';
      f.setAttribute('aria-label', fab.label);
      f.title = fab.label;
      f.innerHTML = icon('plusBig');
      f.addEventListener('click', fab.onClick);
      wrap.append(f);
    }
    const btns = new Map();
    for (const it of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'm-nav-btn' + (it.primary ? ' primary-nav' : '');
      b.innerHTML = `<span class="m-ico">${icon(it.icon)}<b class="m-badge" hidden></b></span><span class="m-lbl"></span>`;
      b.querySelector('.m-lbl').textContent = it.label;
      b.addEventListener('click', it.onClick);
      btns.set(it.id, b);
      nav.append(b);
    }
    document.body.append(wrap);
    document.body.classList.add('has-m-nav');
    return {
      el: wrap,
      setActive(id) { for (const [k, b] of btns) { b.classList.toggle('on', k === id); b.toggleAttribute('aria-current', k === id); } },
      setBadge(id, n) { const x = btns.get(id)?.querySelector('.m-badge'); if (x) { x.textContent = n; x.hidden = !n; } },
    };
  }

  /** Underlined tabs: tabs = [{ id, label }], onPick(id). Returns { el, set(tabs, activeId) }. */
  function topTabs(onPick, label) {
    const box = document.createElement('div');
    box.className = 'm-tabs no-print';
    box.setAttribute('role', 'tablist');
    box.setAttribute('aria-label', label || 'Sections');
    return {
      el: box,
      set(tabs, active) {
        box.replaceChildren(...tabs.map((t) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.setAttribute('role', 'tab');
          b.textContent = t.label;
          b.setAttribute('aria-selected', t.id === active);
          if (t.id === active) b.className = 'on';
          b.addEventListener('click', () => onPick(t.id));
          return b;
        }));
        box.hidden = tabs.length < 2;
        const on = box.querySelector('.on'); // keep the chosen tab in view (sideways only)
        if (on) box.scrollLeft = on.offsetLeft - (box.clientWidth - on.offsetWidth) / 2;
      },
    };
  }

  /** A progress ring (0..1) with something in the middle. Returns the element; el.set(p) changes it. */
  function ring({ p = 0, color = '#16171a', center = '', size = 'md', label } = {}) {
    const box = document.createElement('div');
    box.className = 'ring ring-' + size;
    box.style.setProperty('--rc', color);
    if (label) { box.setAttribute('role', 'img'); box.setAttribute('aria-label', label); }
    const C = 2 * Math.PI * 42;
    box.innerHTML = `<svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="42" class="ring-trk"/><circle cx="50" cy="50" r="42" class="ring-val" style="stroke-dasharray:${C};stroke-dashoffset:${C}"/></svg><span class="ring-mid"></span>`;
    box.querySelector('.ring-mid').append(center);
    box.set = (v) => {
      const x = Math.max(0, Math.min(1, Number(v) || 0));
      box.querySelector('.ring-val').style.strokeDashoffset = C * (1 - x);
      box.classList.toggle('ring-empty', x === 0);
    };
    requestAnimationFrame(() => box.set(p));
    return box;
  }

  /**
   * A row of days or weeks: items = [{ key, top, num, state: 'done' | 'open' | 'later', current, title }].
   * The chosen one (selected) sits on a white tile. onPick(key) when tapped (none: not tappable).
   */
  function strip(items, selected, onPick) {
    const box = document.createElement('div');
    box.className = 'strip no-print';
    for (const it of items) {
      const b = document.createElement(onPick ? 'button' : 'div');
      if (onPick) { b.type = 'button'; b.addEventListener('click', () => onPick(it.key)); }
      b.className = `strip-day ${it.state || 'open'}${it.key === selected ? ' sel' : ''}${it.current ? ' now' : ''}`;
      if (it.title) b.title = it.title;
      if (it.key === selected) b.setAttribute('aria-current', 'true');
      const top = document.createElement('span'); top.className = 'strip-top'; top.textContent = it.top;
      const num = document.createElement('span'); num.className = 'strip-num'; num.textContent = it.num;
      b.append(top, num);
      box.append(b);
    }
    requestAnimationFrame(() => { const s = box.querySelector('.sel'); if (s) box.scrollLeft = s.offsetLeft - (box.clientWidth - s.offsetWidth) / 2; });
    return box;
  }

  // ---- Category colours and icons (the same in the staff app and the admin console) ----
  // Colours are handed out in inventory order from soft, clearly different hues.
  const CAT_HUES = [140, 30, 215, 280, 5, 175, 48, 330, 250, 95, 195, 15];
  const EMOJI = [[/ready-made/, '🫓'], [/sweet/, '🍮'], [/snack/, '🍿'], [/takeaway|box/, '🥡'], [/plate|cutlery/, '🍴'], [/^drinks$/, '🥤'], [/^cleaning$/, '🧽'],
    [/meat|chicken|egg|seafood/, '🍗'], [/dairy|milk|cheese/, '🥛'], [/veg|produce|herb/, '🥬'], [/frozen/, '❄️'],
    [/tin|sauce|condiment/, '🥫'], [/rice|bread|noodle|grain/, '🍚'], [/dal|pulse|bean|lentil/, '🫘'], [/oil/, '🫗'],
    [/spice|masala/, '🌶️'], [/dry|baking/, '🧂'], [/drink|beverage/, '🥤'], [/clean|dispos/, '🧽'], [/added by you|other/, '📝']];
  const catEmoji = (cat) => (EMOJI.find(([re]) => re.test(String(cat || '').toLowerCase())) || [, '📦'])[1];
  let hueSrc = null, hueCats = [];
  /** The hue (0-359) for a category. `items` is the inventory, in its own order. */
  function catHue(cat, items) {
    if (items !== hueSrc) { hueSrc = items; hueCats = [...new Set((items || []).map((it) => it.category))]; }
    const i = hueCats.indexOf(cat);
    if (i >= 0) return CAT_HUES[i % CAT_HUES.length];
    let h = 0; for (const c of String(cat)) h = (h * 31 + c.charCodeAt(0)) % 997;
    return CAT_HUES[h % CAT_HUES.length];
  }

  /** The n-th colour of the same set (used for suppliers). */
  const hueAt = (n) => CAT_HUES[((n % CAT_HUES.length) + CAT_HUES.length) % CAT_HUES.length];

  /** A business's brand: its accent colour on buttons and highlights, and its logo next to the name.
   *  Remembered on this device so the next visit shows it straight away. */
  function applyBrand(brand, key) {
    const b = brand || {}, root = document.documentElement;
    if (b.color) { root.style.setProperty('--accent', b.color); root.style.setProperty('--brand-accent', b.color); root.dataset.brand = '1'; }
    else { root.style.removeProperty('--accent'); root.style.removeProperty('--brand-accent'); delete root.dataset.brand; }
    document.querySelectorAll('.brand-logo').forEach((n) => n.remove());
    const h1 = document.querySelector('header.top h1');
    if (b.logo && h1) { const img = document.createElement('img'); img.className = 'brand-logo'; img.decoding = 'async'; img.src = b.logo; img.alt = ''; h1.prepend(img); }
    if (key) try { localStorage.setItem('brand:' + key, JSON.stringify(b)); } catch {}
  }
  /** The brand remembered on this device (to show before the page has loaded). */
  const savedBrand = (key) => { try { return JSON.parse(localStorage.getItem('brand:' + key) || 'null'); } catch { return null; } };

  /** A loading placeholder: n shimmering rows (or 'card'/'line' shapes), so nothing shows blank. */
  function skeletonRows(n = 3, kind = 'bar') {
    const w = document.createElement('div');
    w.className = 'skel-wrap'; w.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < n; i++) { const d = document.createElement('div'); d.className = 'skel skel-' + kind; if (kind === 'line') d.style.width = (90 - i * 15) + '%'; w.append(d); }
    return w;
  }
  window.skeletonRows = skeletonRows;
  /**
   * An empty screen people don't get lost on: a picture, what this place is for, and (usually)
   * one button to the next step. action = { label, run }.
   */
  function emptyState(icon, title, hint, action) {
    const w = document.createElement('div'); w.className = 'empty-state';
    const i = document.createElement('div'); i.className = 'es-ico'; i.textContent = icon; i.setAttribute('aria-hidden', 'true');
    const b = document.createElement('b'); b.textContent = title;
    const p = document.createElement('p'); p.textContent = hint;
    w.append(i, b, p);
    if (action) { const a = document.createElement('button'); a.type = 'button'; a.className = 'primary es-btn'; a.textContent = action.label; a.addEventListener('click', action.run); w.append(a); }
    return w;
  }
  window.emptyState = emptyState;
  /** Fade and slide a newly shown tab or view in (restarts if switched quickly). */
  function enter(node) {
    if (!node || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    node.classList.remove('view-in'); void node.offsetWidth; node.classList.add('view-in');
  }

  window.appNav = { enter, bottomNav, topTabs, icon, ring, strip, catHue, catEmoji, hueAt, applyBrand, savedBrand };
})();
