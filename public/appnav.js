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
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
  };
  const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${P[name] || ''}</svg>`;

  /**
   * items: [{ id, icon, label, onClick, primary }]
   * Returns { el, setActive(id), setBadge(id, n) }.
   */
  function bottomNav(items, label) {
    const nav = document.createElement('nav');
    nav.className = 'm-nav no-print';
    nav.setAttribute('aria-label', label || 'Main');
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
    document.body.append(nav);
    document.body.classList.add('has-m-nav');
    return {
      el: nav,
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

  window.appNav = { bottomNav, topTabs, icon };
})();
