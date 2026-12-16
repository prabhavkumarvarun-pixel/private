'use strict';
// Add inventory: read Excel (.xlsx) and CSV files, guess the columns, and add many items at once
// (from a file or typed in), only for the owner's own business.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const importer = require('./importer');

/** A small .xlsx file (a zip of XML), built here so the test needs nothing installed. */
function xlsx(sheetXml, sharedStrings) {
  const files = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns:r="r"><sheets><sheet name="Empty" sheetId="1" r:id="rId9"/><sheet name="Stock &amp; prices" sheetId="2" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships><Relationship Id="rId9" Target="worksheets/sheet9.xml"/><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet9.xml': '<worksheet><sheetData/></worksheet>',
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${sheetXml}</sheetData></worksheet>`,
    ...(sharedStrings && { 'xl/sharedStrings.xml': `<sst>${sharedStrings.map((s) => `<si>${s}</si>`).join('')}</sst>` }),
  };
  const locals = [], central = []; let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text), data = zlib.deflateRawSync(raw), nm = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nm, data); central.push(ch, nm); off += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ---------- reading files ----------
{
  // CSV: quotes, commas inside quotes, a BOM, CRLF and empty lines.
  let r = importer.parse(Buffer.from('﻿Item,Category,Price,Supplier\r\n"Rice, basmati",Grains,"$1,018.50",Costco\r\n\r\nOnions,Veg,,\r\n"Say ""hi""",,2,\r\n'), 'list.csv');
  assert.deepStrictEqual(r.rows, [['Item', 'Category', 'Price', 'Supplier'], ['Rice, basmati', 'Grains', '$1,018.50', 'Costco'], ['Onions', 'Veg', '', ''], ['Say "hi"', '', '2', '']]);
  // Semicolons (European Excel) and tabs.
  assert.deepStrictEqual(importer.parse(Buffer.from('Name;Price\nMilk;1,5\n'), 'a.csv').rows, [['Name', 'Price'], ['Milk', '1,5']]);
  assert.deepStrictEqual(importer.parse(Buffer.from('Name\tGroup\nMilk\tDairy\n'), 'a.txt').rows, [['Name', 'Group'], ['Milk', 'Dairy']]);
  // Windows code page (not UTF-8).
  assert.strictEqual(importer.parse(Buffer.from('Item\nJalape\xf1os\n', 'latin1'), 'a.csv').rows[1][0], 'Jalapeños');

  // XLSX: shared strings (with rich text), inline strings, numbers, gaps between cells, entities.
  const x = xlsx(
    '<row r="1"><c r="A1"/></row>' +
    '<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c><c r="C2" t="inlineStr"><is><t>Unit cost</t></is></c><c r="E2" t="s"><v>2</v></c></row>' +
    '<row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3" t="str"><v>Dairy &amp; eggs</v></c><c r="C3"><v>3.4900000000000002</v></c><c r="E3" t="s"><v>4</v></c></row>' +
    '<row r="4"><c r="A4" t="inlineStr"><is><t>Paper towels</t></is></c><c r="C4"><v>12</v></c></row>',
    ['<t>Product</t>', '<t>Department</t>', '<t>Vendor</t>', '<r><t>Whole </t></r><r><t xml:space="preserve">milk</t></r>', '<t>US Foods</t>']);
  r = importer.parse(x, 'stock.xlsx');
  assert.strictEqual(r.sheet, 'Stock & prices', 'the first sheet with data');
  assert.deepStrictEqual(r.rows, [['Product', 'Department', 'Unit cost', '', 'Vendor'], ['Whole milk', 'Dairy & eggs', '3.49', '', 'US Foods'], ['Paper towels', '', '12', '', '']]);
  assert.deepStrictEqual(importer.guessColumns(r.rows), { header: 0, map: { name: 0, category: 1, price: 2, supplier: 4 } });
  // Recognised even when not named .xlsx.
  assert.strictEqual(importer.parse(x, 'upload').rows.length, 3);

  // Old and unreadable files get a clear message.
  const xls = Buffer.alloc(64); xls.writeUInt32LE(0xe011cfd0, 0);
  assert.throws(() => importer.parse(xls, 'old.xls'), /\.xls\).*Save As/);
  assert.throws(() => importer.parse(Buffer.from('x'), 'a.numbers'), /Numbers/);
  assert.throws(() => importer.parse(Buffer.from('PK\x03\x04 broken'), 'a.xlsx'), /could not be read/);
  assert.throws(() => importer.parse(Buffer.from([1, 0, 2, 0]), 'a.bin'), /could not be read/);

  // Column guessing: headers in other words, a title row above them, and no header at all.
  const g = (rows) => importer.guessColumns(rows);
  assert.deepStrictEqual(g([['Item code', 'Item description', 'Qty on hand', 'Supplier name', 'Cost']]).map, { name: 1, category: -1, price: 4, supplier: 3 });
  assert.deepStrictEqual(g([['Spice Garden stock list', ''], ['', ''], ['Category', 'Item']]), { header: 2, map: { name: 1, category: 0, price: -1, supplier: -1 } });
  assert.deepStrictEqual(g([['Stock on hand', 'Ingredient', 'Type']]).map, { name: 1, category: 2, price: -1, supplier: -1 });
  assert.deepStrictEqual(g([['Onions', 'Veg', '2.50'], ['Milk', 'Dairy', '3']]), { header: -1, map: { name: 0, category: 1, price: 2, supplier: -1 } });
  assert.deepStrictEqual(g([['12', 'Onions'], ['4', 'Milk']]).map.name, 1, 'the first text column is the name');
}

// ---------- the API ----------
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'supply-inventory-'));
process.env.DATA_DIR = DATA_DIR;
delete process.env.REQUIRE_LOGIN; delete process.env.STAFF_CODE; delete process.env.KEEP_V1; delete process.env.ADMIN_PIN; delete process.env.V1_BUSINESS_ID;
const { createServer } = require('./server');

(async () => {
  const server = createServer().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = 'GET', body, cookie, raw } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }) }, body: raw ?? (body && JSON.stringify(body)) });
    const set = (r.headers.getSetCookie?.() || [])[0];
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, body: json, cookie: set && set.split(';')[0] };
  };
  const register = async (businessName, email) => {
    const r = await call('/api/owner/register', { method: 'POST', body: { type: 'commercial', businessName, firstName: 'Maya', lastName: 'Rao', email, password: 'Tamarind#Curry2027' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return { cookie: r.cookie, id: r.body.business.id };
  };
  const file = (buf, filename) => ({ filename, data: 'data:application/octet-stream;base64,' + buf.toString('base64') });
  try {
    const a = await register('Spice Garden', 'maya@example.com');
    const b = await register('Other Cafe', 'sam@example.com');
    assert.deepStrictEqual((await call('/api/admin/items', { cookie: a.cookie })).body.items, [], 'a new business starts with no items');

    // Only signed-in owners: strangers get 401, and cannot send large bodies.
    assert.strictEqual((await call('/api/admin/items/import/preview', { method: 'POST', body: file(Buffer.from('Item\nX\n'), 'a.csv') })).status, 401);
    assert.strictEqual((await call('/api/admin/items/import/preview', { method: 'POST', raw: JSON.stringify({ data: 'A'.repeat(400 * 1024) }) })).status, 413);

    // Preview: nothing saved, columns guessed.
    const csv = 'Item,Category,Price,Supplier\nOnions,Vegetables,12.50,Restaurant Depot\nBasmati rice,Grains,$18.99,Fresh Farms\nonions,Veg,1,\n,No name,,\nPaper towels,,abc,\n';
    let r = await call('/api/admin/items/import/preview', { method: 'POST', cookie: a.cookie, body: file(Buffer.from(csv), 'stock.csv') });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.headers, ['Item', 'Category', 'Price', 'Supplier']);
    assert.deepStrictEqual(r.body.map, { name: 0, category: 1, price: 2, supplier: 3 });
    assert.strictEqual(r.body.total, 5);
    assert.strictEqual(r.body.hasHeader, true);
    assert.deepStrictEqual((await call('/api/admin/items', { cookie: a.cookie })).body.items, []);
    // A larger file (over the usual 200 KB) is fine for the owner.
    const big = 'Item,Price\n' + Array.from({ length: 6000 }, (_, i) => `Item number ${i} with a long name,${i}.25`).join('\n');
    r = await call('/api/admin/items/import/preview', { method: 'POST', cookie: a.cookie, body: file(Buffer.from(big), 'big.csv') });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.rows.length, importer.MAX_ROWS); assert.strictEqual(r.body.truncated, true);
    // Bad files.
    assert.match((await call('/api/admin/items/import/preview', { method: 'POST', cookie: a.cookie, body: {} })).body.error, /Choose/);
    assert.match((await call('/api/admin/items/import/preview', { method: 'POST', cookie: a.cookie, body: file(Buffer.from('\n\n'), 'e.csv') })).body.error, /empty/);
    assert.match((await call('/api/admin/items/import/preview', { method: 'POST', cookie: a.cookie, body: file(Buffer.from('PK\x03\x04junk'), 'x.xlsx') })).body.error, /could not be read/);

    // Import: new items added, repeats skipped, new suppliers created, a bad price left blank.
    const rows = [
      { name: 'Onions', category: 'Vegetables', price: '12.50', supplier: 'restaurant depot' },
      { name: 'Basmati rice', category: 'Grains', price: '$18.99', supplier: 'Fresh Farms' },
      { name: 'onions', category: 'Veg', price: '1' },
      { name: '  ', category: 'No name' },
      { name: 'Paper towels', category: '', price: 'abc' },
    ];
    r = await call('/api/admin/items/import', { method: 'POST', cookie: a.cookie, body: { items: rows, how: 'file' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual({ ...r.body, problems: undefined }, { added: 3, updated: 0, skipped: 2, suppliersAdded: 1, problems: undefined });
    assert.match(r.body.problems[0], /Paper towels.*left blank/);
    let items = (await call('/api/admin/items', { cookie: a.cookie })).body.items;
    const by = Object.fromEntries(items.map((i) => [i.name, i]));
    assert.deepStrictEqual(Object.keys(by).sort(), ['Basmati rice', 'Onions', 'Paper towels']);
    assert.strictEqual(by.Onions.price, 12.5); assert.strictEqual(by['Basmati rice'].price, 18.99);
    assert.strictEqual(by['Paper towels'].category, 'Other'); assert.ok(!('price' in by['Paper towels']));
    assert.deepStrictEqual(by.Onions.restaurants, [a.id]);
    const sups = (await call('/api/admin/suppliers', { cookie: a.cookie })).body.suppliers;
    assert.strictEqual(by.Onions.supplierId, sups.find((x) => x.name === 'Restaurant Depot').id, 'an existing supplier, any case');
    assert.strictEqual(by['Basmati rice'].supplierId, sups.find((x) => x.name === 'Fresh Farms').id, 'a new supplier was added');
    // Staff of the business see the items straight away.
    const staff = await call('/api/account/register', { method: 'POST', body: { username: 'ravi', name: 'Ravi', password: 'curry-leaves-9', businessId: (await call('/api/admin/check', { cookie: a.cookie })).body.business.code } });
    assert.strictEqual(staff.status, 200, JSON.stringify(staff.body));
    const cat = await call(`/api/catalog?r=${a.id}`, { cookie: staff.cookie });
    assert.deepStrictEqual((cat.body.items || []).map((i) => i.name).sort(), ['Basmati rice', 'Onions', 'Paper towels']);

    // Importing again: skipped, unless updating, which changes category, price and supplier.
    r = await call('/api/admin/items/import', { method: 'POST', cookie: a.cookie, body: { items: [{ name: 'ONIONS', category: 'Veg', price: '9' }] } });
    assert.deepStrictEqual([r.body.added, r.body.skipped], [0, 1]);
    r = await call('/api/admin/items/import', { method: 'POST', cookie: a.cookie, body: { items: [{ name: 'ONIONS', category: 'Veg', price: '9', supplier: 'Costco' }, { name: 'Milk' }], update: true, how: 'manual' } });
    assert.deepStrictEqual([r.body.added, r.body.updated, r.body.suppliersAdded], [1, 1, 0]);
    items = (await call('/api/admin/items', { cookie: a.cookie })).body.items;
    const onions = items.find((i) => i.name === 'Onions');
    assert.deepStrictEqual([onions.category, onions.price], ['Veg', 9], 'updated in place, name kept');
    assert.strictEqual(items.length, 4);

    // Each business only touches its own items and suppliers.
    assert.deepStrictEqual((await call('/api/admin/items', { cookie: b.cookie })).body.items, []);
    r = await call('/api/admin/items/import', { method: 'POST', cookie: b.cookie, body: { items: [{ name: 'Onions', supplier: 'Fresh Farms' }] } });
    assert.deepStrictEqual([r.body.added, r.body.suppliersAdded], [1, 1], 'same names are fine in another business; its own Fresh Farms');
    assert.strictEqual((await call('/api/admin/items', { cookie: a.cookie })).body.items.length, 4);
    assert.strictEqual((await call('/api/admin/suppliers', { cookie: a.cookie })).body.suppliers.filter((x) => x.name === 'Fresh Farms').length, 1);

    // Limits and nonsense.
    assert.strictEqual((await call('/api/admin/items/import', { method: 'POST', cookie: a.cookie, body: { items: [] } })).status, 400);
    assert.strictEqual((await call('/api/admin/items/import', { method: 'POST', cookie: a.cookie, body: { items: 'x' } })).status, 400);
    assert.strictEqual((await call('/api/admin/items/import', { method: 'POST', cookie: a.cookie, body: { items: Array.from({ length: importer.MAX_ROWS + 1 }, (_, i) => ({ name: 'i' + i })) } })).status, 400);
    r = await call('/api/admin/items/import', { method: 'POST', cookie: a.cookie, body: { items: [null, 5, { name: 'x'.repeat(200) }] } });
    assert.deepStrictEqual([r.body.added, r.body.skipped], [1, 2]);
    assert.ok((await call('/api/admin/items', { cookie: a.cookie })).body.items.some((i) => i.name.length === 80), 'long names are cut');

    // Activity shows the import.
    const act = (await call('/api/admin/activity', { cookie: a.cookie })).body.entries;
    assert.ok(act.some((e) => e.type === 'items-imported' && e.how === 'manual' && e.added === 1 && e.updated === 1), JSON.stringify(act.slice(0, 3)));

    console.log('All inventory tests passed');
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
