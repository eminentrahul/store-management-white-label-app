'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DATA_FILE = process.env.DATA_FILE
  ? path.resolve(process.env.DATA_FILE)
  : path.join(__dirname, '..', 'data', 'db.json');

/**
 * Demo data (known-password accounts!) is seeded ONLY outside production,
 * unless explicitly forced. Production (NODE_ENV=production) or
 * SEED_DEMO=false starts empty — see seed.emptySeed() / BOOTSTRAP_ADMIN_*.
 * SEED_DEMO=true in production is honoured but loudly warned about.
 */
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const DEMO_MODE = process.env.SEED_DEMO === 'true'
  ? true
  : process.env.SEED_DEMO === 'false' || IS_PRODUCTION ? false : true;

let db = null;

function load() {
  if (db) return db;
  if (fs.existsSync(DATA_FILE)) {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } else {
    const seedModule = require('./seed');
    if (DEMO_MODE) {
      if (IS_PRODUCTION) console.warn('[security] WARNING: SEED_DEMO=true in production — demo accounts with publicly known passwords were created. Remove them before real use.');
      db = seedModule.seed();
    } else {
      db = seedModule.emptySeed();
    }
    save();
  }
  // Forward-compatible: ensure every collection exists.
  for (const k of ['users','stores','categories','items','staff','orders','bookings','coupons','favorites','payments','sessions']) {
    if (!Array.isArray(db[k])) db[k] = [];
  }
  return db;
}
/** Atomic write: tmp file + rename, so a crash never corrupts the DB.
 *  The DB holds password hashes and customer PII: owner-only permissions. */
function save() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, DATA_FILE);
  try { fs.chmodSync(DATA_FILE, 0o600); } catch { /* non-POSIX fs */ }
}
module.exports = { load, save, DATA_FILE, DEMO_MODE, IS_PRODUCTION };
