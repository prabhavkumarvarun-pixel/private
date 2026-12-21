'use strict';
/**
 * Receipt photos. Kept apart from the rest of the data, so the app's data (held in memory and
 * saved on every change) stays small and quick: with DATABASE_URL in the receipt_photos table,
 * otherwise as files in DATA_DIR/receipts. The list of photos (who, when, which week) is in
 * db.receipts like everything else; only the pictures themselves live here.
 */
const fs = require('fs');
const path = require('path');

let opt = { dir: null, store: null };
function init({ dir, store }) { opt = { dir: path.join(dir, 'receipts'), store: store && store.enabled ? store : null }; }
const file = (id) => path.join(opt.dir, id.replace(/[^\w-]/g, '') + '.img');

async function put(id, rid, mime, data) {
  if (opt.store) {
    await opt.store.query('INSERT INTO receipt_photos (id, business_id, mime, data) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data', [id, rid, mime, data]);
    return;
  }
  await fs.promises.mkdir(opt.dir, { recursive: true });
  await fs.promises.writeFile(file(id), Buffer.concat([Buffer.from(mime.padEnd(32, ' ')), data]));
}
async function get(id) {
  if (opt.store) {
    const r = (await opt.store.query('SELECT mime, data FROM receipt_photos WHERE id = $1', [id])).rows[0];
    return r ? { mime: r.mime, data: r.data } : null;
  }
  try {
    const buf = await fs.promises.readFile(file(id));
    return { mime: buf.subarray(0, 32).toString().trim(), data: buf.subarray(32) };
  } catch { return null; }
}
async function del(id) {
  if (opt.store) { await opt.store.query('DELETE FROM receipt_photos WHERE id = $1', [id]); return; }
  await fs.promises.unlink(file(id)).catch(() => {});
}
const where = () => (opt.store ? 'the database (table "receipt_photos")' : opt.dir);

module.exports = { init, put, get, del, where };
