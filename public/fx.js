// Shared effects for the home page and the admin portal's first page.
(() => {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Types each phrase, pauses, deletes it, types the next. A cursor blinks, so the line never looks empty. */
  async function typewriter(node, phrases) {
    if (!node || !phrases.length) return;
    node.classList.add('typing');
    if (reduce) { node.textContent = phrases[0]; return; }
    let i = 0;
    let text = node.textContent;
    for (;;) {
      await wait(2200);
      while (text.length) { text = text.slice(0, -1); node.textContent = text; await wait(28); }
      i = (i + 1) % phrases.length;
      for (const ch of phrases[i]) { text += ch; node.textContent = text; await wait(55 + Math.random() * 40); }
    }
  }

  /** Little "live activity" bubbles that pop in around a card, one after another. */
  async function bubbles(host, items, { every = 2600, max = 2 } = {}) {
    if (!host || !items.length || reduce) return;
    const slots = ['b-tl', 'b-br', 'b-tr', 'b-bl']; // above, below, above, below: never on top of the card
    let i = 0;
    await wait(1200);
    for (;;) {
      const [ico, text, sub] = items[i % items.length];
      const b = document.createElement('div');
      b.className = 'bubble ' + slots[i % slots.length];
      b.innerHTML = '<span class="b-ico"></span><span class="b-txt"><b></b><small></small></span>';
      b.querySelector('.b-ico').textContent = ico;
      b.querySelector('b').textContent = text;
      b.querySelector('small').textContent = sub;
      host.append(b);
      const live = host.querySelectorAll('.bubble:not(.gone)');
      if (live.length > max) { const old = live[0]; old.classList.add('gone'); setTimeout(() => old.remove(), 500); }
      i++;
      await wait(every);
    }
  }

  /** The floating icons drift a little with the mouse. */
  function parallax(bg) {
    if (!bg || reduce || !matchMedia('(pointer: fine)').matches) return;
    const spans = [...bg.children];
    addEventListener('pointermove', (e) => {
      const x = e.clientX / innerWidth - 0.5, y = e.clientY / innerHeight - 0.5;
      spans.forEach((s, k) => { const d = 10 + (k % 4) * 9; s.style.translate = `${-x * d}px ${-y * d}px`; });
    }, { passive: true });
  }

  window.FX = { typewriter, bubbles, parallax };
})();
