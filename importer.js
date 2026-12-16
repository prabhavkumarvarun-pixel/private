'use strict';
/**
 * Read an inventory list the owner uploads: Excel (.xlsx) or CSV.
 * No dependencies: an .xlsx file is a zip of XML files, read with zlib.
 * parse() gives the rows as text; guessColumns() finds the item, category, price and supplier columns.
 */
const zlib = require('zlib');

const MAX_ROWS = 5000;
const MAX_UNZIPPED = 40 * 1024 * 1024; // per file inside the .xlsx (guards against zip bombs)

const fail = (msg) => Object.assign(new Error(msg), { status: 400 });

// ---------- CSV ----------
function decodeText(buf) {
  let s = buf.toString('utf8');
  if (s.includes('�')) s = buf.toString('latin1'); // saved by older Excel in a Windows code page
  return s.replace(/^﻿/, '');
}
function parseCsv(text) {
  const first = text.split(/\r?\n/).find((l) => l.trim()) || '';
  const count = (ch) => first.split(ch).length - 1;
  const sep = [',', ';', '\t'].sort((a, b) => count(b) - count(a))[0];
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"' && cell === '') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
      if (rows.length > MAX_ROWS + 50) break;
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ---------- XLSX ----------
function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw fail('This file could not be read. Save it as .xlsx or .csv and try again.');
  const n = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let k = 0; k < n; k++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10), size = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28), extra = buf.readUInt16LE(off + 30), comment = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    files.set(name, () => {
      if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw fail('This Excel file looks damaged.');
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + size);
      if (method === 0) return data;
      if (method === 8) {
        try { return zlib.inflateRawSync(data, { maxOutputLength: MAX_UNZIPPED }); }
        catch { throw fail('This Excel file is too large or damaged.'); }
      }
      throw fail('This Excel file uses a format that cannot be read. Save it as .xlsx or .csv.');
    });
    off += 46 + nameLen + extra + comment;
  }
  return files;
}
const unxml = (s) => s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
  const map = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  if (map[e.toLowerCase()]) return map[e.toLowerCase()];
  const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
});
const textOf = (xml) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unxml(m[1])).join('');
const colIndex = (ref) => { let n = 0; for (const ch of (ref.match(/^[A-Z]+/i) || [''])[0].toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };

function parseXlsx(buf) {
  const files = unzip(buf);
  const read = (name) => { const f = files.get(name); return f ? f().toString('utf8') : null; };
  const wb = read('xl/workbook.xml');
  if (!wb) throw fail('This does not look like an Excel workbook. Save it as .xlsx or .csv.');
  // Sheets in workbook order; find each one's file from the relationships.
  const rels = read('xl/_rels/workbook.xml.rels') || '';
  const target = {};
  for (const m of rels.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[1])?.[1], t = /\bTarget="([^"]+)"/.exec(m[1])?.[1];
    if (id && t) target[id] = t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, '');
  }
  const sheets = [...wb.matchAll(/<sheet\b([^>]*)\/?>/g)].map((m) => ({
    name: unxml(/\bname="([^"]*)"/.exec(m[1])?.[1] || 'Sheet'),
    file: target[/\br:id="([^"]+)"/.exec(m[1])?.[1]],
  })).filter((s) => s.file && files.has(s.file));
  if (!sheets.length && files.has('xl/worksheets/sheet1.xml')) sheets.push({ name: 'Sheet1', file: 'xl/worksheets/sheet1.xml' });
  const shared = [];
  const ss = read('xl/sharedStrings.xml');
  if (ss) for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1]));
  // The first sheet with something on it.
  for (const s of sheets) {
    const xml = read(s.file) || '';
    const rows = [];
    for (const r of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const row = [];
      for (const c of (r[1] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1], inner = c[2] || '';
        const ref = /\br="([A-Z]+)\d+"/i.exec(attrs)?.[1];
        const type = /\bt="([^"]+)"/.exec(attrs)?.[1] || 'n';
        const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        let val = '';
        if (type === 's') val = shared[Number(v)] ?? '';
        else if (type === 'inlineStr') val = textOf(inner);
        else if (type === 'b') val = v === '1' ? 'TRUE' : 'FALSE';
        else if (v != null) val = unxml(v);
        if (type === 'n' && val !== '' && Number.isFinite(Number(val))) val = String(Math.round(Number(val) * 1e6) / 1e6);
        row[ref ? colIndex(ref) : row.length] = val;
      }
      rows.push(Array.from(row, (x) => x ?? ''));
      if (rows.length > MAX_ROWS + 50) break;
    }
    if (rows.some((r) => r.some((x) => String(x).trim()))) return { sheet: s.name, rows };
  }
  return { sheet: sheets[0]?.name || 'Sheet1', rows: [] };
}

/** Read an uploaded file into rows of text. */
function parse(buf, filename = '') {
  const ext = (String(filename).toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  const isZip = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
  if (ext === 'xls' || (buf.length > 8 && buf.readUInt32LE(0) === 0xe011cfd0)) throw fail('This is an old Excel file (.xls). In Excel choose File → Save As → Excel Workbook (.xlsx) or CSV, then upload that.');
  if (ext === 'numbers') throw fail('Numbers files cannot be read. In Numbers choose File → Export To → Excel or CSV, then upload that.');
  let out;
  if (isZip || ext === 'xlsx' || ext === 'xlsm') out = parseXlsx(buf);
  else {
    if (buf.includes(0)) throw fail('This file could not be read. Upload an Excel (.xlsx) or CSV file.');
    out = { sheet: null, rows: parseCsv(decodeText(buf)) };
  }
  // Trim cells and drop empty rows and trailing empty columns.
  let rows = out.rows.map((r) => r.map((x) => String(x ?? '').replace(/\s+/g, ' ').trim())).filter((r) => r.some(Boolean));
  const width = Math.max(0, ...rows.map((r) => { let n = r.length; while (n && !r[n - 1]) n--; return n; }));
  rows = rows.map((r) => Array.from({ length: width }, (_, i) => r[i] || ''));
  return { sheet: out.sheet, rows };
}

// ---------- which column is which ----------
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9$ ]+/g, ' ').replace(/\s+/g, ' ').trim();
const FIELDS = {
  supplier: (h) => /\b(supplier|vendor|bought from|source|distributor|store|shop)\b/.test(h),
  category: (h) => /\b(category|categories|group|type|department|dept|section|class|aisle)\b/.test(h),
  price: (h) => /\b(price|cost|rate|amount|\$|unit price|unit cost)\b/.test(h) && !/\b(total|extended)\b/.test(h),
  name: (h) => /\b(item|items|name|product|products|description|ingredient|ingredients|article|stock|material|goods)\b/.test(h) && !/\b(code|id|sku|no|number|qty|quantity|par|unit|units|uom|hand|level|count|min|max|reorder)\b/.test(h),
};
const isNum = (s) => /^\$?\s*-?\d[\d,]*(\.\d+)?$/.test(String(s).trim());

/**
 * Find the header row (if any) and which column holds each field.
 * Returns { header: index or -1, map: { name, category, price, supplier } } with -1 for a missing column.
 */
function guessColumns(rows) {
  const oneColumn = rows.every((x) => x.filter(Boolean).length <= 1);
  for (let r = 0; r < Math.min(rows.length, 10); r++) {
    // A title above the table ("Spice Garden stock list") is one cell on its own: not the header.
    if (!oneColumn && rows[r].filter(Boolean).length < 2) continue;
    const heads = rows[r].map(norm);
    const map = { name: -1, category: -1, price: -1, supplier: -1 };
    for (const f of ['supplier', 'category', 'price', 'name']) {
      // An exact match first ("Item", "Name"), else the first that fits.
      const exact = heads.findIndex((h, i) => !Object.values(map).includes(i) && FIELDS[f](h) && h.split(' ').length <= 2);
      map[f] = exact >= 0 ? exact : heads.findIndex((h, i) => !Object.values(map).includes(i) && FIELDS[f](h));
    }
    if (map.name >= 0) return { header: r, map };
  }
  // No header: the first text column is the name; then a text column for the category and a number column for the price.
  const sample = rows.slice(0, 50), width = rows[0]?.length || 0;
  const textCol = (skip) => { for (let i = 0; i < width; i++) if (!skip.includes(i) && sample.filter((x) => x[i] && !isNum(x[i])).length > sample.length / 2) return i; return -1; };
  const name = textCol([]);
  const category = name >= 0 ? textCol([name]) : -1;
  let price = -1;
  for (let i = 0; i < width; i++) if (i !== name && sample.filter((x) => x[i]).length && sample.filter((x) => x[i]).every((x) => isNum(x[i]))) { price = i; break; }
  return { header: -1, map: { name: Math.max(0, name), category, price, supplier: -1 } };
}

module.exports = { parse, guessColumns, parseCsv, MAX_ROWS };
