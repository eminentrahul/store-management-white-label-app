'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DATA_FILE = process.env.DATA_FILE
  ? path.resolve(process.env.DATA_FILE)
  : path.join(__dirname, '..', 'data', 'db.json');

let db = null;

function load() {
  if (db) return db;
  if (fs.existsSync(DATA_FILE)) {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } else {
    db = require('./seed').seed();
    save();
  }
  // Forward-compatible: ensure every collection exists.
  for (const k of ['users','stores','categories','items','staff','orders','bookings','coupons','favorites','payments','sessions']) {
    if (!Array.isArray(db[k])) db[k] = [];
  }
  return db;
}
/** Atomic write: tmp file + rename, so a crash never corrupts the DB. */
function save() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
module.exports = { load, save, DATA_FILE };
