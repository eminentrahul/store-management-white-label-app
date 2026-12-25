'use strict';
const crypto = require('node:crypto');

/** scrypt password hashing: "salt:hash" hex. */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string' || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  if (!salt || !/^[0-9a-f]+$/i.test(hash || '')) return false;
  const candidate = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}
/** Precomputed hash verified against when the account does not exist, so
 *  login timing does not reveal whether an email is registered. */
const DUMMY_HASH = hashPassword(crypto.randomBytes(24).toString('hex'));
const newToken = () => crypto.randomBytes(32).toString('hex');
/** Sessions are stored hashed: a leaked DB file must not yield live tokens. */
const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
/** 128-bit random IDs: unguessable, so IDOR-by-enumeration is not practical
 *  (authorization checks remain the real boundary). */
const newId = (prefix) => `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
/** Fields safe to return about a user. Never includes the password hash,
 *  internal CRM notes, or store memberships. */
function publicUser(u) {
  if (!u) return null;
  const { passwordHash, notes, storeIds, ...rest } = u;
  return rest;
}
module.exports = { hashPassword, verifyPassword, DUMMY_HASH, newToken, hashToken, newId, publicUser };
