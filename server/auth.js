'use strict';
const crypto = require('node:crypto');

/** scrypt password hashing: "salt:hash" hex. */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}
const newToken = () => crypto.randomBytes(32).toString('hex');
const newId = (prefix) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
function publicUser(u) {
  if (!u) return null;
  const { passwordHash, ...rest } = u;
  return rest;
}
module.exports = { hashPassword, verifyPassword, newToken, newId, publicUser };
