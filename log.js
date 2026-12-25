'use strict';
/**
 * Structured logs: one JSON object per line, e.g.
 *   {"time":"…","level":"error","msg":"Server error","request_id":"…","trace_id":"…","method":"POST","route":"/api/board","status":500,"ms":12,"err":{"message":"…","stack":"…"}}
 * Railway shows these as fields you can filter by (level, route, request_id, …).
 *
 * JSON on Railway (NODE_ENV=production); readable plain lines on your own computer and in the
 * tests. LOG_FORMAT=json or LOG_FORMAT=text picks one. LOG_LEVEL=debug|info|warn|error.
 *
 * Never logged: passwords, cookies, tokens, keys, hashes (fields with those names are replaced
 * with "[hidden]"), and email addresses anywhere in a line (replaced with "[email]").
 * Every line written while a request is being answered carries its request_id and trace_id.
 */
const { AsyncLocalStorage } = require('async_hooks');
const util = require('util');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MIN = LEVELS[String(process.env.LOG_LEVEL || '').toLowerCase()] || LEVELS.info;
const JSON_OUT = process.env.LOG_FORMAT ? process.env.LOG_FORMAT === 'json' : process.env.NODE_ENV === 'production';
const context = new AsyncLocalStorage(); // the request being answered: { request_id, trace_id, method, route, … }

const SECRET_KEY = /pass(word)?|secret|token|cookie|authori[sz]ation|api[-_]?key|private|hash|salt|setup[-_]?code|^code$/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/g;
const scrub = (s) => String(s).replace(EMAIL, '[email]');

/** A copy of a value that is safe to write down (secrets hidden, emails masked). */
function clean(v, depth = 0) {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return scrub(v).slice(0, 4000);
  if (v instanceof Error) return { message: scrub(v.message), ...(v.code && { code: v.code }), stack: scrub(v.stack || '').split('\n').slice(0, 12).join('\n') };
  if (depth > 4) return '[…]';
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => clean(x, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = SECRET_KEY.test(k) ? '[hidden]' : clean(x, depth + 1);
    return out;
  }
  return scrub(String(v));
}

const original = { log: console.log, warn: console.warn, error: console.error };
let sink = (level, line) => (level === 'error' || level === 'warn' ? original.error : original.log)(line);

function write(level, msg, fields = {}) {
  if (LEVELS[level] < MIN) return;
  const ctx = context.getStore() || {};
  if (msg instanceof Error) { fields = { ...fields, err: msg }; msg = msg.message; }
  const entry = { time: new Date().toISOString(), level, msg: scrub(msg), ...clean(ctx), ...clean(fields) };
  if (JSON_OUT) return sink(level, JSON.stringify(entry));
  // Plain text: the message, then any fields as key=value (the stack on its own lines).
  const extra = Object.entries(entry).filter(([k]) => !['time', 'level', 'msg', 'err'].includes(k)).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`);
  sink(level, [entry.msg, ...extra].join(' ') + (entry.err?.stack ? '\n' + entry.err.stack : ''));
}

const log = {
  debug: (msg, f) => write('debug', msg, f),
  info: (msg, f) => write('info', msg, f),
  warn: (msg, f) => write('warn', msg, f),
  error: (msg, f) => write('error', msg, f),
  context,
  clean,
  /** Run fn with these request details attached to every line it logs. */
  withContext: (fields, fn) => context.run({ ...fields }, fn),
  /** Add details to the current request's context (e.g. the business, once known). */
  set: (fields) => { const s = context.getStore(); if (s) Object.assign(s, fields); },
  /** Send console.log / warn / error through here too, so every line is structured and scrubbed. */
  install() {
    const fmt = (args) => {
      const err = args.find((a) => a instanceof Error);
      const text = args.filter((a) => a !== err).map((a) => (typeof a === 'string' ? a : util.inspect(a, { depth: 3, breakLength: Infinity }))).join(' ');
      return [text || (err && err.message) || '', err ? { err } : {}];
    };
    console.log = (...a) => write('info', ...fmt(a));
    console.info = console.log;
    console.warn = (...a) => write('warn', ...fmt(a));
    console.error = (...a) => write('error', ...fmt(a));
  },
  /** For tests: collect lines instead of printing them. */
  _sink: (fn) => { const old = sink; sink = fn; return () => { sink = old; }; },
  JSON_OUT,
};
module.exports = log;
