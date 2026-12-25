'use strict';
/**
 * Counting tries (wrong passwords, sign-ups from one place) to slow down guessing. Kept with the
 * app's data, not in one copy's memory, so every copy of the app counts the same tries: a bot
 * can't get more guesses by landing on another copy. Each change is made with the write lock
 * (it happens in a POST), so counts are never lost. Only the last 15 minutes are kept.
 */
const WINDOW = 15 * 60 * 1000;
const MAX_KEYS = 5000;

function make(getDb, saveDb, prefix) {
  const all = () => { const db = getDb(); return db.loginTries && typeof db.loginTries === 'object' ? db.loginTries : (db.loginTries = {}); };
  const recent = (key, now = Date.now()) => (all()[prefix + key] || []).filter((t) => now - t < WINDOW);
  return {
    /** Has key had at least max tries in the last 15 minutes? */
    tooMany(key, max) { return recent(key).length >= max; },
    note(key) {
      const o = all(), now = Date.now();
      o[prefix + key] = [...recent(key, now), now].slice(-100);
      // Tidy: drop keys with nothing recent, and the oldest if there are very many.
      const keys = Object.keys(o);
      if (keys.length > 200) for (const k of keys) if (!(o[k] || []).some((t) => now - t < WINDOW)) delete o[k];
      const left = Object.keys(o);
      if (left.length > MAX_KEYS) for (const k of left.sort((a, b) => Math.max(...o[a]) - Math.max(...o[b])).slice(0, left.length - MAX_KEYS)) delete o[k];
      saveDb();
    },
    clear(key) { const o = all(); if (o[prefix + key]) { delete o[prefix + key]; saveDb(); } },
  };
}
module.exports = { make, WINDOW };
