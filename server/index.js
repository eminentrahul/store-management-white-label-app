'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const { hashPassword, verifyPassword, DUMMY_HASH, newToken, hashToken, newId, publicUser } = require('./auth');
const { TEMPLATES } = require('./templates');
const { makeStore } = require('./seed');
const payments = require('./payments');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, '..', 'public');
const ORDER_STATUSES = ['pending', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled'];
const BOOKING_STATUSES = ['pending', 'confirmed', 'completed', 'cancelled', 'no_show'];
const ROLES = ['platform_admin', 'store_admin', 'staff', 'customer'];
/** Legal state transitions. Terminal states have no outgoing edges, and
 *  forward flow cannot skip steps (pending -> completed is rejected). */
const ORDER_TRANSITIONS = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['completed', 'cancelled'],
  completed: [], cancelled: [],
};
const BOOKING_TRANSITIONS = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['completed', 'cancelled', 'no_show'],
  completed: [], cancelled: [], no_show: [],
};
const SESSION_TTL_MS = Math.min(30, Math.max(1, Number(process.env.SESSION_TTL_DAYS) || 7)) * 864e5;
const MAX_BODY_BYTES = 256 * 1024;

/* ---------------- web hardening: headers + CORS ----------------
 * Same-origin by default: no Access-Control-Allow-Origin is emitted unless
 * CORS_ORIGIN names exact origins (comma separated). Auth is a bearer
 * header (not a cookie), so there is no CSRF surface to defend.
 * CSP allows inline script/style because the vanilla SPA uses inline event
 * handlers/styles; everything else is locked to 'self', framing is denied,
 * and objects/base-uri/form actions are pinned down. */
function securityHeaders(req) {
  const h = {
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  const proto = req.headers['x-forwarded-proto'];
  if (req.socket.encrypted || proto === 'https') h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  const origin = req.headers.origin;
  const allowed = (process.env.CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
  if (origin && allowed.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Vary'] = 'Origin';
  }
  return h;
}
let currentReq = null; // set per-request so send() can attach headers
const send = (res, status, body) => {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    ...securityHeaders(currentReq),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
};
const fail = (res, status, code, message, extraHeaders) => {
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  return send(res, status, { error: { code, message } });
};
const round2 = (n) => Math.round(n * 100) / 100;

/** Bounded body reader. Keeps the raw text (webhook signatures need it),
 *  discards anything past the limit instead of buffering it, and only
 *  accepts a JSON object. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { tooLarge = true; chunks.length = 0; return; }
      if (!tooLarge) chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return reject(Object.assign(new Error('Request body too large'), { status: 413, code: 'payload_too_large' }));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({ body: {}, rawBody: '' });
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return reject(Object.assign(new Error('Invalid JSON body'), { status: 400, code: 'invalid_json' })); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        return reject(Object.assign(new Error('JSON body must be an object'), { status: 400, code: 'invalid_json' }));
      resolve({ body: parsed, rawBody: raw });
    });
    req.on('error', reject);
  });
}

/* ---------------- rate limiting (in-memory, per instance) ---------------- */
const rateBuckets = new Map();
function clientIp(req) {
  if (process.env.TRUST_PROXY === 'true') {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff;
  }
  return req.socket.remoteAddress || 'unknown';
}
/** Returns seconds to wait if `key` is over `max` hits in `windowMs`, else 0.
 *  With record=false it only peeks (used for login lockout checks). */
function rateLimit(key, max, windowMs, record = true) {
  const now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now - b.start > windowMs) { b = { start: now, count: 0 }; rateBuckets.set(key, b); }
  if (b.count >= max) return Math.max(1, Math.ceil((b.start + windowMs - now) / 1000));
  if (record) b.count += 1;
  if (rateBuckets.size > 10000) { // opportunistic cleanup
    for (const [k, v] of rateBuckets) if (now - v.start > windowMs) rateBuckets.delete(k);
  }
  return 0;
}
const rateClear = (key) => rateBuckets.delete(key);

function currentUser(req, data) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token || token.length > 256) return null;
  const hashed = hashToken(token);
  const session = data.sessions.find(s => s.tokenHash === hashed && new Date(s.expiresAt) > new Date());
  return session ? data.users.find(u => u.id === session.userId) || null : null;
}
function startSession(data, userId) {
  const token = newToken();
  const now = Date.now();
  data.sessions = data.sessions.filter(s => new Date(s.expiresAt) > new Date(now));
  data.sessions.push({ tokenHash: hashToken(token), userId, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + SESSION_TTL_MS).toISOString() });
  return token;
}
const isPlatform = (u) => u && u.role === 'platform_admin';
const isStoreTeam = (u, store) => Boolean(u && store && u.role !== 'customer' &&
  (isPlatform(u) || store.ownerId === u.id || (u.storeIds || []).includes(store.id)));
/** Day-to-day operations: platform, store owner/admin, and staff members. */
const canOperate = (u, store) => isStoreTeam(u, store);
/** Sensitive management (settings, catalog/staff/coupon writes, payments,
 *  CRM edits): platform, owner, or store_admin member — not staff. */
const canManageStore = (u, store) => Boolean(isStoreTeam(u, store) &&
  (isPlatform(u) || store.ownerId === u.id || u.role === 'store_admin'));
const canManage = canOperate; // legacy alias used for visibility checks
const canAdmin = canOperate;
const str = (v, max = 200) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const num = (v, fallback = 0) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return fallback;
};
const clampNum = (v, min, max, fallback = min) => Math.min(max, Math.max(min, num(v, fallback)));
const bool = (v, fallback = false) => v === true || v === 'true' ? true : v === false || v === 'false' ? false : fallback;
const isHexColor = (v) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);

/* ---------------- public projections (never leak internals) ---------------- */
function publicStore(store) {
  if (!store) return null;
  const { ownerId, payment, ...rest } = store;
  return {
    ...rest,
    contact: { phone: store.contact?.phone || '', address: store.contact?.address || '', city: store.contact?.city || '' },
    settings: {
      deliveryFee: store.settings?.deliveryFee || 0,
      freeDeliveryAbove: store.settings?.freeDeliveryAbove ?? null,
      minOrder: store.settings?.minOrder || 0,
      bookingSlotMins: store.settings?.bookingSlotMins || 30,
      tables: store.settings?.tables || 0,
    },
  };
}
const publicStaff = (s) => ({ id: s.id, storeId: s.storeId, name: s.name, title: s.title, specialties: s.specialties || [], active: s.active });
const publicItem = (i) => { const { sku, ...rest } = i; return rest; };
const publicCategory = (c) => ({ id: c.id, storeId: c.storeId, name: c.name, sortOrder: c.sortOrder, active: c.active });

/* ---------------- nested-object sanitizers (no mass assignment) ---------------- */
function sanitizeBranding(input, base = {}) {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  if (isHexColor(input.primary)) out.primary = input.primary;
  if (isHexColor(input.accent)) out.accent = input.accent;
  if (input.logoInitials !== undefined) out.logoInitials = str(input.logoInitials, 3).toUpperCase();
  return out;
}
function sanitizeTerminology(input, base = {}) {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  for (const k of ['catalog', 'item', 'order', 'booking', 'staff'])
    if (input[k] !== undefined && str(input[k], 40)) out[k] = str(input[k], 40);
  return out;
}
function sanitizeModules(input, base = {}) {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  for (const k of ['orders', 'bookings', 'inventory', 'staff', 'coupons', 'loyalty', 'tables'])
    if (input[k] !== undefined) out[k] = bool(input[k], out[k]);
  return out;
}
function sanitizeContact(input, base = {}) {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  if (input.email !== undefined) out.email = str(input.email, 120);
  if (input.phone !== undefined) out.phone = str(input.phone, 30);
  if (input.address !== undefined) out.address = str(input.address, 200);
  if (input.city !== undefined) out.city = str(input.city, 60);
  return out;
}
function sanitizeHours(input, base = {}) {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  for (const d of ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])
    if (input[d] !== undefined) {
      const v = str(input[d], 30);
      if (/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(v) || /^closed$/i.test(v)) out[d] = v;
    }
  return out;
}
function sanitizeSettings(input, base = {}) {
  const out = { ...base };
  if (!input || typeof input !== 'object') return out;
  if (input.deliveryFee !== undefined) out.deliveryFee = clampNum(input.deliveryFee, 0, 100000);
  if (input.freeDeliveryAbove !== undefined) out.freeDeliveryAbove = clampNum(input.freeDeliveryAbove, 0, 10000000);
  if (input.minOrder !== undefined) out.minOrder = clampNum(input.minOrder, 0, 1000000);
  if (input.bookingSlotMins !== undefined) out.bookingSlotMins = Math.floor(clampNum(input.bookingSlotMins, 5, 480, 30));
  if (input.tables !== undefined) out.tables = Math.floor(clampNum(input.tables, 0, 10000));
  return out;
}
/** Store payment config is display metadata only — provider name + offline
 *  methods. Secrets belong in env vars and are stripped if ever sent. */
function sanitizePayment(input, base = {}) {
  const out = { provider: base.provider ?? null, offlineMethods: base.offlineMethods || ['pay_at_store', 'cash_on_delivery'] };
  if (!input || typeof input !== 'object') return out;
  if (input.provider !== undefined)
    out.provider = ['razorpay', 'stripe', 'paypal', 'cashfree', null].includes(input.provider) ? input.provider : out.provider;
  if (Array.isArray(input.offlineMethods))
    out.offlineMethods = input.offlineMethods.filter(m => ['pay_at_store', 'cash_on_delivery'].includes(m));
  return out;
}
function sanitizeVariants(input) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 20).map(v => typeof v === 'string'
    ? { name: str(v, 60) }
    : { name: str(v?.name, 60), ...(v?.price !== undefined ? { price: clampNum(v.price, 0, 10000000) } : {}) }
  ).filter(v => v.name);
}
function sanitizeAddons(input) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 20)
    .map(a => ({ name: str(a?.name, 60), price: clampNum(a?.price, 0, 10000000) }))
    .filter(a => a.name);
}
const sanitizeSpecialties = (input) => (Array.isArray(input) ? input : str(input, 300).split(','))
  .map(x => str(x, 40)).filter(Boolean).slice(0, 20);

async function handleApi(req, res, url) {
  const data = db.load();
  const user = currentUser(req, data);
  const method = req.method;
  const p = url.pathname;
  const { body, rawBody } = ['POST', 'PATCH', 'PUT'].includes(method) ? await readBody(req) : { body: {}, rawBody: '' };
  const needAuth = () => { if (!user) { fail(res, 401, 'unauthorized', 'Login required'); return false; } return true; };
  const storeById = (id) => data.stores.find(s => s.id === id);
  const needStoreRole = (store, check, message) => {
    if (!store) { fail(res, 404, 'not_found', 'Store not found'); return false; }
    if (!needAuth()) return false;
    if (!check(user, store)) { fail(res, 403, 'forbidden', message); return false; }
    return true;
  };
  /** Operations (orders/bookings/overview): staff members included. */
  const needStoreAdmin = (store) => needStoreRole(store, canOperate, 'You do not manage this store');
  /** Sensitive management (settings/catalog writes/payments): no staff. */
  const needStoreManager = (store) => needStoreRole(store, canManageStore, 'Only the store owner/admin can do this');
  const ip = clientIp(req);

  // ---------- health / meta ----------
  if (p === '/api/health' && method === 'GET')
    return send(res, 200, { ok: true, service: 'store-management-white-label-app', time: new Date().toISOString(), stores: data.stores.length, demoMode: db.DEMO_MODE });
  if (p === '/api/templates' && method === 'GET')
    return send(res, 200, { templates: Object.entries(TEMPLATES).map(([type, t]) => {
      const { sampleItems, ...rest } = t; return { type, ...rest };
    }) });

  // ---------- auth ----------
  if (p === '/api/auth/register' && method === 'POST') {
    const wait = rateLimit(`register:${ip}`, 20, 3600e3);
    if (wait) return fail(res, 429, 'rate_limited', 'Too many registrations from this address. Try again later.', { 'Retry-After': String(wait) });
    const name = str(body.name, 80), email = str(body.email, 160).toLowerCase(), password = typeof body.password === 'string' ? body.password : '';
    const role = ['customer', 'store_admin'].includes(body.role) ? body.role : 'customer';
    if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'validation', 'Valid name and email are required');
    if (password.length < 10 || password.length > 200 || !/[A-Za-z]/.test(password) || !/\d/.test(password))
      return fail(res, 400, 'validation', 'Password must be 10-200 characters and include a letter and a number');
    if (data.users.some(u => u.email === email)) return fail(res, 409, 'conflict', 'Email already registered');
    const u = { id: newId('user'), name, email, passwordHash: hashPassword(password), role, storeIds: [], phone: str(body.phone, 30), loyaltyPoints: 0, notes: '', createdAt: new Date().toISOString() };
    data.users.push(u);
    const token = startSession(data, u.id);
    db.save();
    return send(res, 201, { token, user: publicUser(u) });
  }
  if (p === '/api/auth/login' && method === 'POST') {
    const email = str(body.email, 160).toLowerCase();
    const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
    // Lockout: 10 failures per account+IP in 15 minutes (plus a wider
    // per-IP ceiling against credential stuffing across accounts).
    const accountKey = `login:${ip}:${email}`;
    const locked = rateLimit(accountKey, 10, 15 * 60e3, false) || rateLimit(`login-ip:${ip}`, 50, 15 * 60e3, false);
    if (locked) return fail(res, 429, 'rate_limited', 'Too many failed login attempts. Try again later.', { 'Retry-After': String(locked) });
    const u = data.users.find(x => x.email === email);
    // Always run a scrypt verify (dummy hash for unknown emails) so the
    // response time does not reveal whether the account exists.
    const ok = verifyPassword(password, u ? u.passwordHash : DUMMY_HASH);
    if (!u || !ok) {
      rateLimit(accountKey, 10, 15 * 60e3);
      rateLimit(`login-ip:${ip}`, 50, 15 * 60e3);
      return fail(res, 401, 'invalid_credentials', 'Invalid email or password');
    }
    rateClear(accountKey);
    const token = startSession(data, u.id);
    db.save();
    return send(res, 200, { token, user: publicUser(u) });
  }
  if (p === '/api/auth/logout' && method === 'POST') {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (token) {
      const hashed = hashToken(token);
      data.sessions = data.sessions.filter(s => s.tokenHash !== hashed);
      db.save();
    }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/auth/me' && method === 'GET') {
    if (!needAuth()) return;
    return send(res, 200, { user: publicUser(user) });
  }
  if (p === '/api/profile' && method === 'PATCH') {
    if (!needAuth()) return;
    if (body.name !== undefined) user.name = str(body.name, 80) || user.name;
    if (body.phone !== undefined) user.phone = str(body.phone, 30);
    db.save();
    return send(res, 200, { user: publicUser(user) });
  }

  // ---------- stores ----------
  if (p === '/api/stores' && method === 'GET') {
    let stores = data.stores;
    if (url.searchParams.get('mine') === '1') {
      if (!needAuth()) return;
      // Full records only for stores this user actually operates.
      stores = isPlatform(user) ? stores : stores.filter(s => canOperate(user, s));
      return send(res, 200, { stores });
    }
    stores = stores.filter(s => s.active);
    const q = (url.searchParams.get('q') || '').slice(0, 100).toLowerCase();
    const type = url.searchParams.get('type');
    if (q) stores = stores.filter(s => `${s.name} ${s.tagline} ${s.contact.city}`.toLowerCase().includes(q));
    if (type) stores = stores.filter(s => s.type === type);
    return send(res, 200, { stores: stores.map(publicStore) });
  }
  if (p === '/api/stores' && method === 'POST') {
    if (!needAuth()) return;
    if (!['platform_admin', 'store_admin'].includes(user.role)) return fail(res, 403, 'forbidden', 'Only store admins can onboard a store');
    const storeWait = rateLimit(`create-store:${user.id}`, 50, 86400e3);
    if (storeWait) return fail(res, 429, 'rate_limited', 'Store creation limit reached for today.', { 'Retry-After': String(storeWait) });
    const type = TEMPLATES[body.type] ? body.type : 'generic';
    const name = str(body.name, 80);
    if (!name) return fail(res, 400, 'validation', 'Store name is required');
    const store = makeStore(type, name, user.id);
    if (body.tagline) store.tagline = str(body.tagline, 120);
    if (body.city) store.contact.city = str(body.city, 60);
    if (body.phone) store.contact.phone = str(body.phone, 30);
    if (body.currency && /^[A-Za-z]{3}$/.test(str(body.currency, 3))) store.currency = str(body.currency, 3).toUpperCase();
    if (body.branding) store.branding = sanitizeBranding(body.branding, store.branding);
    data.stores.push(store);
    if (!user.storeIds.includes(store.id)) user.storeIds.push(store.id);
    // Seed catalog from template so the store is usable immediately.
    const t = TEMPLATES[type]; const catByName = {};
    t.categories.forEach((catName, i) => {
      const c = { id: newId('cat'), storeId: store.id, name: catName, sortOrder: i, active: true };
      data.categories.push(c); catByName[catName] = c.id;
    });
    if (body.seedCatalog !== false) {
      for (const [cat, itemName, description, price, durationMins, stock] of t.sampleItems) {
        data.items.push({ id: newId('item'), storeId: store.id, categoryId: catByName[cat], name: itemName, description, price, durationMins, stock, sku: '', icon: t.icon, variants: [], addons: [], active: true, createdAt: new Date().toISOString() });
      }
    }
    db.save();
    return send(res, 201, { store });
  }
  let m = p.match(/^\/api\/stores\/([^/]+)$/);
  if (m && method === 'GET') {
    const store = storeById(m[1]);
    if (!store || (!store.active && !canOperate(user, store))) return fail(res, 404, 'not_found', 'Store not found');
    // Operators get the full record; everyone else the public projection
    // (no ownerId, no payment config, no contact email).
    return send(res, 200, { store: canOperate(user, store) ? store : publicStore(store) });
  }
  if (m && method === 'PATCH') {
    const store = storeById(m[1]);
    if (!needStoreManager(store)) return;
    if (body.name !== undefined && str(body.name, 80)) store.name = str(body.name, 80);
    if (body.tagline !== undefined) store.tagline = str(body.tagline, 120);
    if (body.currency !== undefined && /^[A-Za-z]{3}$/.test(str(body.currency, 3))) store.currency = str(body.currency, 3).toUpperCase();
    if (body.active !== undefined) store.active = bool(body.active, store.active);
    if (body.taxRate !== undefined) store.taxRate = clampNum(body.taxRate, 0, 50);
    if (body.branding) store.branding = sanitizeBranding(body.branding, store.branding);
    if (body.terminology) store.terminology = sanitizeTerminology(body.terminology, store.terminology);
    if (body.modules) store.modules = sanitizeModules(body.modules, store.modules);
    if (body.contact) store.contact = sanitizeContact(body.contact, store.contact);
    if (body.hours) store.hours = sanitizeHours(body.hours, store.hours);
    if (body.settings) store.settings = sanitizeSettings(body.settings, store.settings);
    if (body.payment) store.payment = sanitizePayment(body.payment, store.payment);
    if (Array.isArray(body.fulfilment)) {
      const modes = [...new Set(body.fulfilment.filter(f => ['delivery', 'pickup', 'dine_in', 'in_store', 'appointment'].includes(f)))];
      if (modes.length) store.fulfilment = modes;
    }
    if (body.type && TEMPLATES[body.type]) store.type = body.type;
    db.save();
    return send(res, 200, { store });
  }
  if (m && method === 'DELETE') {
    if (!needAuth()) return;
    if (!isPlatform(user)) return fail(res, 403, 'forbidden', 'Only platform admin can delete a store');
    const store = storeById(m[1]);
    if (!store) return fail(res, 404, 'not_found', 'Store not found');
    data.stores = data.stores.filter(s => s.id !== store.id);
    db.save();
    return send(res, 200, { ok: true });
  }

  // ---------- catalog ----------
  m = p.match(/^\/api\/stores\/([^/]+)\/catalog$/);
  if (m && method === 'GET') {
    const store = storeById(m[1]);
    if (!store || (!store.active && !canOperate(user, store))) return fail(res, 404, 'not_found', 'Store not found');
    const all = url.searchParams.get('all') === '1' && canOperate(user, store);
    const categories = data.categories.filter(c => c.storeId === store.id && (all || c.active));
    const items = data.items.filter(i => i.storeId === store.id && (all || i.active));
    return send(res, 200, all
      ? { categories, items }
      : { categories: categories.map(publicCategory), items: items.map(publicItem) });
  }
  m = p.match(/^\/api\/stores\/([^/]+)\/categories$/);
  if (m && method === 'POST') {
    const store = storeById(m[1]);
    if (!needStoreManager(store)) return;
    if (!str(body.name, 60)) return fail(res, 400, 'validation', 'Category name is required');
    const c = { id: newId('cat'), storeId: store.id, name: str(body.name, 60), sortOrder: data.categories.filter(x => x.storeId === store.id).length, active: bool(body.active, true) };
    data.categories.push(c); db.save();
    return send(res, 201, { category: c });
  }
  m = p.match(/^\/api\/categories\/([^/]+)$/);
  if (m && ['PATCH', 'DELETE'].includes(method)) {
    const c = data.categories.find(x => x.id === m[1]);
    if (!c) return fail(res, 404, 'not_found', 'Category not found');
    if (!needStoreManager(storeById(c.storeId))) return;
    if (method === 'DELETE') { data.categories = data.categories.filter(x => x.id !== c.id); db.save(); return send(res, 200, { ok: true }); }
    if (body.name !== undefined) c.name = str(body.name, 60) || c.name;
    if (body.active !== undefined) c.active = bool(body.active, c.active);
    if (body.sortOrder !== undefined) c.sortOrder = Math.floor(clampNum(body.sortOrder, 0, 10000));
    db.save();
    return send(res, 200, { category: c });
  }
  const validCategoryId = (storeId, categoryId) => {
    if (categoryId === null || categoryId === undefined || categoryId === '') return null;
    const c = data.categories.find(x => x.id === categoryId && x.storeId === storeId);
    return c ? c.id : undefined; // undefined = belongs to another store / unknown
  };
  m = p.match(/^\/api\/stores\/([^/]+)\/items$/);
  if (m && method === 'POST') {
    const store = storeById(m[1]);
    if (!needStoreManager(store)) return;
    if (!str(body.name, 100) || num(body.price, -1) < 0 || num(body.price) > 10000000)
      return fail(res, 400, 'validation', 'Item name and a valid non-negative price are required');
    const categoryId = validCategoryId(store.id, body.categoryId);
    if (categoryId === undefined) return fail(res, 400, 'validation', 'Category does not belong to this store');
    const item = {
      id: newId('item'), storeId: store.id, categoryId,
      name: str(body.name, 100), description: str(body.description, 500), price: round2(num(body.price)),
      durationMins: body.durationMins === null || body.durationMins === '' || body.durationMins === undefined ? null : Math.floor(clampNum(body.durationMins, 0, 1440)),
      stock: body.stock === null || body.stock === '' || body.stock === undefined ? null : Math.floor(clampNum(body.stock, 0, 1000000)),
      sku: str(body.sku, 40), icon: str(body.icon, 8) || TEMPLATES[store.type]?.icon || '🧰',
      variants: sanitizeVariants(body.variants),
      addons: sanitizeAddons(body.addons),
      active: bool(body.active, true), createdAt: new Date().toISOString(),
    };
    data.items.push(item); db.save();
    return send(res, 201, { item });
  }
  m = p.match(/^\/api\/items\/([^/]+)\/adjust-stock$/);
  if (m && method === 'POST') {
    const item = data.items.find(x => x.id === m[1]);
    if (!item) return fail(res, 404, 'not_found', 'Item not found');
    if (!needStoreAdmin(storeById(item.storeId))) return;
    if (item.stock === null) return fail(res, 400, 'validation', 'Item does not track stock');
    item.stock = body.set !== undefined
      ? Math.floor(clampNum(body.set, 0, 1000000))
      : Math.floor(clampNum(item.stock + clampNum(body.delta, -1000000, 1000000), 0, 1000000));
    db.save();
    return send(res, 200, { item });
  }
  m = p.match(/^\/api\/items\/([^/]+)$/);
  if (m && ['PATCH', 'DELETE'].includes(method)) {
    const item = data.items.find(x => x.id === m[1]);
    if (!item) return fail(res, 404, 'not_found', 'Item not found');
    if (!needStoreManager(storeById(item.storeId))) return;
    if (method === 'DELETE') { data.items = data.items.filter(x => x.id !== item.id); db.save(); return send(res, 200, { ok: true }); }
    if (body.name !== undefined && str(body.name, 100)) item.name = str(body.name, 100);
    if (body.description !== undefined) item.description = str(body.description, 500);
    if (body.sku !== undefined) item.sku = str(body.sku, 40);
    if (body.icon !== undefined) item.icon = str(body.icon, 8) || item.icon;
    if (body.categoryId !== undefined) {
      const categoryId = validCategoryId(item.storeId, body.categoryId);
      if (categoryId === undefined) return fail(res, 400, 'validation', 'Category does not belong to this store');
      item.categoryId = categoryId;
    }
    if (body.price !== undefined) item.price = round2(clampNum(body.price, 0, 10000000));
    if (body.durationMins !== undefined) item.durationMins = body.durationMins === null || body.durationMins === '' ? null : Math.floor(clampNum(body.durationMins, 0, 1440));
    if (body.stock !== undefined) item.stock = body.stock === null || body.stock === '' ? null : Math.floor(clampNum(body.stock, 0, 1000000));
    if (body.active !== undefined) item.active = bool(body.active, item.active);
    if (Array.isArray(body.variants)) item.variants = sanitizeVariants(body.variants);
    if (Array.isArray(body.addons)) item.addons = sanitizeAddons(body.addons);
    db.save();
    return send(res, 200, { item });
  }

  // ---------- staff ----------
  m = p.match(/^\/api\/stores\/([^/]+)\/staff$/);
  if (m && method === 'GET') {
    const store = storeById(m[1]);
    if (!store || (!store.active && !canOperate(user, store))) return fail(res, 404, 'not_found', 'Store not found');
    const all = canOperate(user, store);
    const staff = data.staff.filter(s => s.storeId === store.id && (all || s.active));
    // Public/customer view: name/title/specialties only — no email/phone.
    return send(res, 200, { staff: all ? staff : staff.map(publicStaff) });
  }
  if (m && method === 'POST') {
    const store = storeById(m[1]);
    if (!needStoreManager(store)) return;
    if (!str(body.name, 80)) return fail(res, 400, 'validation', 'Staff name is required');
    const s = { id: newId('staff'), storeId: store.id, name: str(body.name, 80), title: str(body.title, 80), email: str(body.email, 120), phone: str(body.phone, 30), specialties: sanitizeSpecialties(body.specialties), active: bool(body.active, true) };
    data.staff.push(s); db.save();
    return send(res, 201, { staff: s });
  }
  m = p.match(/^\/api\/staff\/([^/]+)$/);
  if (m && ['PATCH', 'DELETE'].includes(method)) {
    const s = data.staff.find(x => x.id === m[1]);
    if (!s) return fail(res, 404, 'not_found', 'Staff member not found');
    if (!needStoreManager(storeById(s.storeId))) return;
    if (method === 'DELETE') { data.staff = data.staff.filter(x => x.id !== s.id); db.save(); return send(res, 200, { ok: true }); }
    if (body.name !== undefined && str(body.name, 80)) s.name = str(body.name, 80);
    if (body.title !== undefined) s.title = str(body.title, 80);
    if (body.email !== undefined) s.email = str(body.email, 120);
    if (body.phone !== undefined) s.phone = str(body.phone, 30);
    if (body.specialties !== undefined) s.specialties = sanitizeSpecialties(body.specialties);
    if (body.active !== undefined) s.active = bool(body.active, s.active);
    db.save();
    return send(res, 200, { staff: s });
  }

  // ---------- coupons ----------
  const findCoupon = (storeId, code) => data.coupons.find(c => c.storeId === storeId && c.code.toUpperCase() === str(code, 40).toUpperCase());
  const couponIdentity = (phone) => {
    const raw = user ? `user:${user.id}` : phone ? `phone:${String(phone).replace(/\D/g, '')}` : null;
    return raw ? hashToken(raw).slice(0, 32) : null; // stored hashed, never raw PII
  };
  const couponDiscount = (coupon, subtotal, identity = null) => {
    if (!coupon || !coupon.active) return { error: 'Coupon is not active' };
    if (coupon.expiresAt && coupon.expiresAt < new Date().toISOString().slice(0, 10)) return { error: 'Coupon has expired' };
    if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) return { error: 'Coupon usage limit reached' };
    if (coupon.perCustomerLimit && identity &&
        (coupon.redeemedBy || []).filter(x => x === identity).length >= coupon.perCustomerLimit)
      return { error: 'You have already used this coupon' };
    if (subtotal < (coupon.minOrder || 0)) return { error: `Coupon needs a minimum order of ${coupon.minOrder}` };
    const raw = coupon.type === 'percent'
      ? round2(subtotal * Math.min(100, Math.max(0, coupon.value)) / 100)
      : Math.min(Math.max(0, coupon.value), subtotal);
    return { discount: Math.min(raw, subtotal) };
  };
  const validCouponFields = (input, base = {}) => {
    const type = input.type === 'flat' ? 'flat' : input.type === 'percent' ? 'percent' : base.type || 'percent';
    const value = input.value !== undefined ? num(input.value, -1) : base.value;
    if (!(value > 0) || (type === 'percent' && value > 100) || value > 10000000) return null;
    const expiresAt = input.expiresAt !== undefined ? input.expiresAt : base.expiresAt ?? null;
    if (expiresAt !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(expiresAt))) return null;
    return {
      type, value,
      minOrder: clampNum(input.minOrder !== undefined ? input.minOrder : base.minOrder, 0, 10000000),
      expiresAt,
      usageLimit: input.usageLimit === null || input.usageLimit === '' ? null
        : input.usageLimit !== undefined ? Math.floor(clampNum(input.usageLimit, 1, 1000000))
        : base.usageLimit ?? null,
      perCustomerLimit: input.perCustomerLimit === null || input.perCustomerLimit === '' ? null
        : input.perCustomerLimit !== undefined ? Math.floor(clampNum(input.perCustomerLimit, 1, 1000))
        : base.perCustomerLimit ?? null,
    };
  };
  if (p === '/api/coupons/validate' && method === 'POST') {
    const wait = rateLimit(`coupon-validate:${ip}`, 30, 60e3);
    if (wait) return fail(res, 429, 'rate_limited', 'Too many coupon checks. Try again shortly.', { 'Retry-After': String(wait) });
    const store = storeById(body.storeId);
    if (!store || !store.active) return fail(res, 404, 'not_found', 'Store not found');
    if (!store.modules.coupons) return fail(res, 400, 'validation', 'Coupons are disabled for this store');
    const coupon = findCoupon(store.id, body.code);
    if (!coupon) return fail(res, 404, 'not_found', 'Coupon not found');
    // Preview only: the discount is recomputed server-side at order time
    // from catalog prices, never from this client-supplied subtotal.
    const r = couponDiscount(coupon, clampNum(body.subtotal, 0, 10000000), couponIdentity(body.customerPhone));
    if (r.error) return fail(res, 400, 'validation', r.error);
    return send(res, 200, { coupon: { code: coupon.code, type: coupon.type, value: coupon.value }, discount: r.discount });
  }
  m = p.match(/^\/api\/stores\/([^/]+)\/coupons$/);
  if (m && method === 'GET') {
    const store = storeById(m[1]);
    if (!needStoreManager(store)) return;
    return send(res, 200, { coupons: data.coupons.filter(c => c.storeId === store.id) });
  }
  if (m && method === 'POST') {
    const store = storeById(m[1]);
    if (!needStoreManager(store)) return;
    const code = str(body.code, 40).toUpperCase();
    const fields = validCouponFields(body);
    if (!/^[A-Z0-9_-]{3,40}$/.test(code) || !fields)
      return fail(res, 400, 'validation', 'Coupon code (3-40 letters/numbers) and a valid value are required; percent coupons cannot exceed 100');
    if (findCoupon(store.id, code)) return fail(res, 409, 'conflict', 'Coupon code already exists for this store');
    const c = { id: newId('cpn'), storeId: store.id, code, ...fields, active: bool(body.active, true), usedCount: 0, redeemedBy: [] };
    data.coupons.push(c); db.save();
    return send(res, 201, { coupon: c });
  }
  m = p.match(/^\/api\/coupons\/([^/]+)$/);
  if (m && ['PATCH', 'DELETE'].includes(method)) {
    const c = data.coupons.find(x => x.id === m[1]);
    if (!c) return fail(res, 404, 'not_found', 'Coupon not found');
    if (!needStoreManager(storeById(c.storeId))) return;
    if (method === 'DELETE') { data.coupons = data.coupons.filter(x => x.id !== c.id); db.save(); return send(res, 200, { ok: true }); }
    const fields = validCouponFields(body, c);
    if (!fields) return fail(res, 400, 'validation', 'Invalid coupon fields; percent coupons cannot exceed 100');
    Object.assign(c, fields);
    if (body.active !== undefined) c.active = bool(body.active, c.active);
    db.save();
    return send(res, 200, { coupon: c });
  }

  // ---------- orders ----------
  if (p === '/api/orders' && method === 'POST') {
    const wait = rateLimit(`order:${ip}`, 60, 3600e3);
    if (wait) return fail(res, 429, 'rate_limited', 'Too many orders from this address. Try again later.', { 'Retry-After': String(wait) });
    const store = storeById(body.storeId);
    if (!store || !store.active) return fail(res, 404, 'not_found', 'Store not found');
    if (!store.modules.orders) return fail(res, 400, 'validation', 'Orders are disabled for this store');
    const lines = Array.isArray(body.items) ? body.items : [];
    if (!lines.length || lines.length > 50) return fail(res, 400, 'validation', 'Order needs between 1 and 50 item lines');
    const fulfilment = store.fulfilment.includes(body.fulfilment) ? body.fulfilment : store.fulfilment[0];
    const paymentMethod = ['pay_at_store', 'cash_on_delivery'].includes(body.paymentMethod) ? body.paymentMethod : 'pay_at_store';
    const snap = [];
    const wantedByItem = new Map(); // aggregate duplicate lines before stock checks
    for (const line of lines) {
      if (!line || typeof line !== 'object') return fail(res, 400, 'validation', 'Invalid order line');
      const item = data.items.find(i => i.id === line.itemId && i.storeId === store.id && i.active);
      if (!item) return fail(res, 400, 'validation', 'One or more items are unavailable');
      const qty = Math.floor(num(line.qty, 0));
      if (qty < 1 || qty > 100) return fail(res, 400, 'validation', 'Quantity per line must be between 1 and 100');
      wantedByItem.set(item.id, (wantedByItem.get(item.id) || 0) + qty);
      // Add-on prices come from the catalog, never from the client: a
      // submitted add-on must exist on the item, at the catalog price.
      const requestedAddons = Array.isArray(line.addons) ? line.addons : [];
      if (requestedAddons.length > 20) return fail(res, 400, 'validation', 'Too many add-ons on one line');
      const addons = [];
      for (const a of requestedAddons) {
        const catalogAddon = (item.addons || []).find(x => x.name.toLowerCase() === str(a?.name, 60).toLowerCase());
        if (!catalogAddon) return fail(res, 400, 'validation', `Add-on "${str(a?.name, 60)}" is not available for ${item.name}`);
        addons.push({ name: catalogAddon.name, price: catalogAddon.price });
      }
      snap.push({ itemId: item.id, name: item.name, price: item.price, qty, addons });
    }
    for (const [itemId, wanted] of wantedByItem) {
      const item = data.items.find(i => i.id === itemId);
      if (item.stock !== null && item.stock < wanted)
        return fail(res, 409, 'conflict', `Only ${item.stock} left of ${item.name}`);
    }
    const subtotal = round2(snap.reduce((s, l) => s + (l.price + l.addons.reduce((a, x) => a + x.price, 0)) * l.qty, 0));
    if (store.settings.minOrder && subtotal < store.settings.minOrder && fulfilment === 'delivery')
      return fail(res, 400, 'validation', `Minimum delivery order is ${store.settings.minOrder}`);
    let discount = 0, coupon = null;
    const identity = couponIdentity(body.customerPhone || user?.phone);
    if (body.couponCode) {
      if (!store.modules.coupons) return fail(res, 400, 'validation', 'Coupons are disabled for this store');
      coupon = findCoupon(store.id, body.couponCode);
      if (!coupon) return fail(res, 404, 'not_found', 'Coupon not found');
      const r = couponDiscount(coupon, subtotal, identity);
      if (r.error) return fail(res, 400, 'validation', r.error);
      discount = r.discount;
    }
    const tax = round2((subtotal - discount) * store.taxRate / 100);
    const deliveryFee = fulfilment === 'delivery' && subtotal - discount < (store.settings.freeDeliveryAbove || Infinity) ? (store.settings.deliveryFee || 0) : 0;
    const order = {
      id: newId('order'), number: `ORD-${1001 + data.orders.length}`, storeId: store.id,
      customerId: user ? user.id : null,
      customerName: str(body.customerName, 80) || (user ? user.name : 'Guest'),
      customerPhone: str(body.customerPhone, 30) || (user ? user.phone : ''),
      items: snap, subtotal, discount, tax, deliveryFee,
      total: round2(subtotal - discount + tax + deliveryFee),
      fulfilment, paymentMethod, paymentStatus: 'pending_offline', paymentId: null,
      status: 'pending', couponCode: coupon ? coupon.code : null, couponIdentity: coupon ? identity : null,
      loyaltyEarned: 0,
      address: str(body.address, 300), notes: str(body.notes, 300),
      history: [{ status: 'pending', at: new Date().toISOString() }], createdAt: new Date().toISOString(),
    };
    for (const [itemId, wanted] of wantedByItem) { const it = data.items.find(i => i.id === itemId); if (it && it.stock !== null) it.stock -= wanted; }
    if (coupon) { coupon.usedCount += 1; if (identity) (coupon.redeemedBy = coupon.redeemedBy || []).push(identity); }
    if (user && store.modules.loyalty) {
      order.loyaltyEarned = Math.floor(order.total / 10);
      user.loyaltyPoints = (user.loyaltyPoints || 0) + order.loyaltyEarned;
    }
    data.payments.push({ id: newId('pay'), storeId: store.id, orderId: order.id, method: paymentMethod, amount: order.total, currency: store.currency, status: 'pending_offline', provider: null, createdAt: order.createdAt });
    data.orders.push(order); db.save();
    return send(res, 201, { order });
  }
  if (p === '/api/orders' && method === 'GET') {
    if (!needAuth()) return;
    let orders = data.orders;
    if (url.searchParams.get('mine') === '1') orders = orders.filter(o => o.customerId === user.id);
    else if (url.searchParams.get('storeId')) {
      const store = storeById(url.searchParams.get('storeId'));
      if (!needStoreAdmin(store)) return;
      orders = orders.filter(o => o.storeId === store.id);
    } else if (isPlatform(user)) { /* all */ }
    else orders = orders.filter(o => o.customerId === user.id);
    if (url.searchParams.get('status')) orders = orders.filter(o => o.status === url.searchParams.get('status'));
    return send(res, 200, { orders: [...orders].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
  }
  m = p.match(/^\/api\/orders\/([^/]+)\/status$/);
  if (m && method === 'PATCH') {
    const order = data.orders.find(o => o.id === m[1]);
    if (!order) return fail(res, 404, 'not_found', 'Order not found');
    if (!needStoreAdmin(storeById(order.storeId))) return;
    if (!ORDER_STATUSES.includes(body.status)) return fail(res, 400, 'validation', `Status must be one of ${ORDER_STATUSES.join(', ')}`);
    if (body.status !== order.status && !ORDER_TRANSITIONS[order.status].includes(body.status))
      return fail(res, 409, 'conflict', `Order cannot move from ${order.status} to ${body.status}`);
    setOrderStatus(data, order, body.status);
    db.save();
    return send(res, 200, { order });
  }
  m = p.match(/^\/api\/orders\/([^/]+)\/cancel$/);
  if (m && method === 'POST') {
    const order = data.orders.find(o => o.id === m[1]);
    if (!order) return fail(res, 404, 'not_found', 'Order not found');
    if (!needAuth()) return;
    const isOwner = order.customerId === user.id;
    if (!(isOwner || canOperate(user, storeById(order.storeId)))) return fail(res, 403, 'forbidden', 'Cannot cancel this order');
    if (['completed', 'cancelled'].includes(order.status)) return fail(res, 409, 'conflict', `Order is already ${order.status}`);
    // Customers may cancel early orders; once preparation starts only the
    // store team can cancel (they may already have spent on ingredients).
    if (isOwner && !canOperate(user, storeById(order.storeId)) && !['pending', 'confirmed'].includes(order.status))
      return fail(res, 409, 'conflict', 'This order is already being prepared; please contact the store to cancel');
    setOrderStatus(data, order, 'cancelled');
    db.save();
    return send(res, 200, { order });
  }
  m = p.match(/^\/api\/orders\/([^/]+)$/);
  if (m && method === 'GET') {
    const order = data.orders.find(o => o.id === m[1]);
    if (!order) return fail(res, 404, 'not_found', 'Order not found');
    if (!needAuth()) return;
    if (!(order.customerId === user.id || canOperate(user, storeById(order.storeId)))) return fail(res, 403, 'forbidden', 'Cannot view this order');
    return send(res, 200, { order });
  }

  // ---------- bookings ----------
  if (p === '/api/bookings' && method === 'POST') {
    const wait = rateLimit(`booking:${ip}`, 60, 3600e3);
    if (wait) return fail(res, 429, 'rate_limited', 'Too many bookings from this address. Try again later.', { 'Retry-After': String(wait) });
    const store = storeById(body.storeId);
    if (!store || !store.active) return fail(res, 404, 'not_found', 'Store not found');
    if (!store.modules.bookings) return fail(res, 400, 'validation', 'Bookings are disabled for this store');
    const date = str(body.date, 10), time = str(body.time, 5);
    const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : null;
    if (!parsedDate || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
      return fail(res, 400, 'validation', 'A real booking date (YYYY-MM-DD) and time (HH:MM) are required');
    if (date < new Date().toISOString().slice(0, 10)) return fail(res, 400, 'validation', 'Booking date cannot be in the past');
    const guests = Math.floor(num(body.guests, 1));
    if (guests < 1 || guests > 100) return fail(res, 400, 'validation', 'Guests must be between 1 and 100');
    const item = body.itemId ? data.items.find(i => i.id === body.itemId && i.storeId === store.id && i.active) : null;
    if (body.itemId && !item) return fail(res, 400, 'validation', 'Selected item is unavailable at this store');
    const member = body.staffId ? data.staff.find(s => s.id === body.staffId && s.storeId === store.id && s.active) : null;
    if (body.staffId && !member) return fail(res, 400, 'validation', 'Selected staff member is unavailable at this store');
    const durationMins = item?.durationMins || store.settings.bookingSlotMins || 30;
    const toMins = (t) => { const [h, mi] = t.split(':').map(Number); return h * 60 + mi; };
    if (member && data.bookings.some(b => {
      if (b.staffId !== member.id || b.date !== date || ['cancelled', 'no_show'].includes(b.status)) return false;
      const start = toMins(b.time), end = start + (b.durationMins || store.settings.bookingSlotMins || 30);
      const newStart = toMins(time), newEnd = newStart + durationMins;
      return newStart < end && start < newEnd; // overlap, not just same start
    })) return fail(res, 409, 'conflict', `${member.name} is already booked around ${time} on ${date}`);
    const booking = {
      id: newId('book'), number: `BKG-${2001 + data.bookings.length}`, storeId: store.id,
      customerId: user ? user.id : null,
      customerName: str(body.customerName, 80) || (user ? user.name : 'Guest'),
      customerPhone: str(body.customerPhone, 30) || (user ? user.phone : ''),
      itemId: item ? item.id : null, itemName: item ? item.name : str(body.itemName, 80) || `${store.terminology.booking}`,
      staffId: member ? member.id : null, staffName: member ? member.name : '',
      date, time, durationMins, guests,
      status: 'pending', notes: str(body.notes, 300), createdAt: new Date().toISOString(),
    };
    data.bookings.push(booking); db.save();
    return send(res, 201, { booking });
  }
  if (p === '/api/bookings' && method === 'GET') {
    if (!needAuth()) return;
    let bookings = data.bookings;
    if (url.searchParams.get('mine') === '1') bookings = bookings.filter(b => b.customerId === user.id);
    else if (url.searchParams.get('storeId')) {
      const store = storeById(url.searchParams.get('storeId'));
      if (!needStoreAdmin(store)) return;
      bookings = bookings.filter(b => b.storeId === store.id);
    } else if (!isPlatform(user)) bookings = bookings.filter(b => b.customerId === user.id);
    return send(res, 200, { bookings: [...bookings].sort((a, b) => `${b.date}${b.time}`.localeCompare(`${a.date}${a.time}`)) });
  }
  m = p.match(/^\/api\/bookings\/([^/]+)\/status$/);
  if (m && method === 'PATCH') {
    const booking = data.bookings.find(b => b.id === m[1]);
    if (!booking) return fail(res, 404, 'not_found', 'Booking not found');
    if (!needStoreAdmin(storeById(booking.storeId))) return;
    if (!BOOKING_STATUSES.includes(body.status)) return fail(res, 400, 'validation', `Status must be one of ${BOOKING_STATUSES.join(', ')}`);
    if (body.status !== booking.status && !BOOKING_TRANSITIONS[booking.status].includes(body.status))
      return fail(res, 409, 'conflict', `Booking cannot move from ${booking.status} to ${body.status}`);
    booking.status = body.status; db.save();
    return send(res, 200, { booking });
  }
  m = p.match(/^\/api\/bookings\/([^/]+)\/cancel$/);
  if (m && method === 'POST') {
    const booking = data.bookings.find(b => b.id === m[1]);
    if (!booking) return fail(res, 404, 'not_found', 'Booking not found');
    if (!needAuth()) return;
    if (!(booking.customerId === user.id || canOperate(user, storeById(booking.storeId)))) return fail(res, 403, 'forbidden', 'Cannot cancel this booking');
    if (['completed', 'cancelled', 'no_show'].includes(booking.status)) return fail(res, 409, 'conflict', `Booking is already ${booking.status}`);
    booking.status = 'cancelled'; db.save();
    return send(res, 200, { booking });
  }

  // ---------- favorites ----------
  if (p === '/api/favorites' && method === 'GET') {
    if (!needAuth()) return;
    return send(res, 200, { favorites: data.favorites.filter(f => f.userId === user.id) });
  }
  if (p === '/api/favorites' && method === 'POST') {
    if (!needAuth()) return;
    const favStore = storeById(body.storeId);
    if (!favStore || !favStore.active) return fail(res, 404, 'not_found', 'Store not found');
    if (body.itemId && !data.items.some(i => i.id === body.itemId && i.storeId === favStore.id && i.active))
      return fail(res, 400, 'validation', 'Item does not belong to this store');
    const existing = data.favorites.find(f => f.userId === user.id && f.storeId === body.storeId && (f.itemId || null) === (body.itemId || null));
    if (existing) { data.favorites = data.favorites.filter(f => f.id !== existing.id); db.save(); return send(res, 200, { favorite: null, removed: true }); }
    const favorite = { id: newId('fav'), userId: user.id, storeId: body.storeId, itemId: body.itemId || null };
    data.favorites.push(favorite); db.save();
    return send(res, 201, { favorite });
  }

  // ---------- admin: overview / reports / customers ----------
  if ((p === '/api/admin/overview' || p === '/api/admin/reports') && method === 'GET') {
    const store = storeById(url.searchParams.get('storeId'));
    if (!needStoreAdmin(store)) return;
    const orders = data.orders.filter(o => o.storeId === store.id);
    const live = orders.filter(o => o.status !== 'cancelled');
    const today = new Date().toISOString().slice(0, 10);
    const byDay = {};
    for (let i = 6; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); byDay[d.toISOString().slice(0, 10)] = 0; }
    for (const o of live) { const d = o.createdAt.slice(0, 10); if (d in byDay) byDay[d] = round2(byDay[d] + o.total); }
    const itemTotals = {}, catTotals = {};
    for (const o of live) for (const l of o.items) {
      itemTotals[l.name] = round2((itemTotals[l.name] || 0) + l.price * l.qty);
      const item = data.items.find(i => i.id === l.itemId);
      const cat = item && data.categories.find(c => c.id === item.categoryId);
      const catName = cat ? cat.name : 'Other';
      catTotals[catName] = round2((catTotals[catName] || 0) + l.price * l.qty);
    }
    return send(res, 200, {
      storeId: store.id,
      kpis: {
        revenue: round2(live.reduce((s, o) => s + o.total, 0)),
        revenueToday: round2(live.filter(o => o.createdAt.startsWith(today)).reduce((s, o) => s + o.total, 0)),
        orders: orders.length,
        openOrders: orders.filter(o => ['pending', 'confirmed', 'preparing', 'ready'].includes(o.status)).length,
        bookings: data.bookings.filter(b => b.storeId === store.id).length,
        upcomingBookings: data.bookings.filter(b => b.storeId === store.id && b.date >= today && ['pending', 'confirmed'].includes(b.status)).length,
        customers: new Set(live.map(o => o.customerId).filter(Boolean)).size,
        avgOrderValue: live.length ? round2(live.reduce((s, o) => s + o.total, 0) / live.length) : 0,
        lowStock: data.items.filter(i => i.storeId === store.id && i.stock !== null && i.stock <= 10).length,
      },
      salesByDay: Object.entries(byDay).map(([date, revenue]) => ({ date, revenue })),
      revenueByCategory: Object.entries(catTotals).map(([category, revenue]) => ({ category, revenue })).sort((a, b) => b.revenue - a.revenue),
      topItems: Object.entries(itemTotals).map(([name, revenue]) => ({ name, revenue })).sort((a, b) => b.revenue - a.revenue).slice(0, 8),
      ordersByStatus: Object.fromEntries(ORDER_STATUSES.map(s => [s, orders.filter(o => o.status === s).length])),
    });
  }
  if (p === '/api/admin/customers' && method === 'GET') {
    const store = storeById(url.searchParams.get('storeId'));
    if (!needStoreAdmin(store)) return;
    const ids = new Set([
      ...data.orders.filter(o => o.storeId === store.id).map(o => o.customerId),
      ...data.bookings.filter(b => b.storeId === store.id).map(b => b.customerId),
    ].filter(Boolean));
    const customers = [...ids].map(id => {
      const u = data.users.find(x => x.id === id);
      if (!u) return null;
      const orders = data.orders.filter(o => o.storeId === store.id && o.customerId === id);
      return { ...publicUser(u), notes: u.notes || '', orderCount: orders.length, totalSpent: round2(orders.filter(o => o.status !== 'cancelled').reduce((s, o) => s + o.total, 0)), lastOrderAt: orders.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.createdAt || null };
    }).filter(Boolean);
    return send(res, 200, { customers });
  }
  m = p.match(/^\/api\/admin\/customers\/([^/]+)$/);
  if (m && method === 'PATCH') {
    if (!needAuth()) return;
    const target = data.users.find(u => u.id === m[1]);
    if (!target || target.role !== 'customer') return fail(res, 404, 'not_found', 'Customer not found');
    // Cross-tenant guard: only a manager of a store this customer has
    // actually ordered/booked with (or the platform admin) may edit CRM
    // notes/loyalty. Being an admin of some other store is not enough.
    const relatedStoreIds = new Set([
      ...data.orders.filter(o => o.customerId === target.id).map(o => o.storeId),
      ...data.bookings.filter(b => b.customerId === target.id).map(b => b.storeId),
    ]);
    const allowed = isPlatform(user) || [...relatedStoreIds].some(id => canManageStore(user, storeById(id)));
    if (!allowed) return fail(res, 403, 'forbidden', 'This customer has no relationship with a store you manage');
    if (body.notes !== undefined) target.notes = str(body.notes, 500);
    if (body.loyaltyDelta !== undefined) target.loyaltyPoints = Math.floor(clampNum((target.loyaltyPoints || 0) + clampNum(body.loyaltyDelta, -100000, 100000), 0, 10000000));
    if (body.loyaltyPoints !== undefined) target.loyaltyPoints = Math.floor(clampNum(body.loyaltyPoints, 0, 10000000));
    db.save();
    return send(res, 200, { customer: { ...publicUser(target), notes: target.notes || '' } });
  }

  // ---------- payments (adapter ready for future development) ----------
  if (p === '/api/payments/config' && method === 'GET') return send(res, 200, { payment: payments.config() });
  if (p === '/api/payments/intent' && method === 'POST') {
    if (!needAuth()) return;
    const wait = rateLimit(`payment-intent:${user.id}`, 60, 3600e3);
    if (wait) return fail(res, 429, 'rate_limited', 'Too many payment attempts. Try again later.', { 'Retry-After': String(wait) });
    // Resolve and authorize the target before anything is recorded: the
    // store must exist, an order (if named) must belong to the caller or a
    // store they operate, and the amount must match that order exactly —
    // client-supplied amounts are never trusted for someone else's order.
    const store = body.storeId ? storeById(body.storeId) : null;
    if (body.storeId && !store) return fail(res, 404, 'not_found', 'Store not found');
    let order = null;
    if (body.orderId) {
      order = data.orders.find(o => o.id === body.orderId);
      if (!order) return fail(res, 404, 'not_found', 'Order not found');
      if (store && order.storeId !== store.id) return fail(res, 400, 'validation', 'Order does not belong to this store');
      if (!(order.customerId === user.id || canOperate(user, storeById(order.storeId))))
        return fail(res, 403, 'forbidden', 'Cannot create a payment for this order');
      if (body.amount !== undefined && Math.abs(num(body.amount, -1) - order.total) > 0.005)
        return fail(res, 400, 'validation', 'Amount does not match the order total');
    }
    if (['pay_at_store', 'cash_on_delivery'].includes(body.method)) {
      // Standalone offline records are a store-team tool; customers record
      // offline payment through checkout (which creates the payment row).
      if (!order && !canOperate(user, store))
        return fail(res, 403, 'forbidden', 'Offline payment records require an order or store-team access');
      const amount = order ? order.total : round2(clampNum(body.amount, 0, 10000000, -1));
      if (!(amount > 0)) return fail(res, 400, 'validation', 'A positive amount is required');
      const payment = { id: newId('pay'), storeId: store ? store.id : order.storeId, orderId: order ? order.id : null, method: body.method, amount, currency: store ? store.currency : payments.config().currency, status: 'pending_offline', provider: null, createdAt: new Date().toISOString() };
      data.payments.push(payment); db.save();
      return send(res, 201, { payment, message: 'Offline payment recorded; collect at fulfilment.' });
    }
    const r = await payments.createIntent({
      amount: order ? order.total : clampNum(body.amount, 0, 10000000),
      currency: store ? store.currency : payments.config().currency,
      orderId: order ? order.id : null, storeId: store ? store.id : null,
    });
    return send(res, r.status, r.body);
  }
  if (p === '/api/payments/webhook' && method === 'POST') {
    // Signature verification happens over the raw body and fails closed
    // when no webhook secret is configured (see server/payments).
    const r = await payments.handleWebhook({ headers: req.headers, rawBody, body });
    return send(res, r.status, r.body);
  }
  m = p.match(/^\/api\/payments\/([^/]+)\/refund$/);
  if (m && method === 'POST') {
    if (!needAuth()) return;
    const payment = data.payments.find(x => x.id === m[1]);
    if (!payment) return fail(res, 404, 'not_found', 'Payment not found');
    if (!canManageStore(user, storeById(payment.storeId)))
      return fail(res, 403, 'forbidden', 'Only the store owner/admin can refund this payment');
    if (body.amount !== undefined && (num(body.amount, -1) <= 0 || num(body.amount) > payment.amount))
      return fail(res, 400, 'validation', 'Refund amount must be positive and no more than the payment amount');
    const r = await payments.refund({ paymentId: payment.id, amount: body.amount });
    return send(res, r.status, r.body);
  }
  if (p === '/api/payments' && method === 'GET') {
    const store = storeById(url.searchParams.get('storeId'));
    if (!needStoreManager(store)) return;
    return send(res, 200, { payments: data.payments.filter(x => x.storeId === store.id), config: payments.config() });
  }

  return fail(res, 404, 'not_found', `No route for ${method} ${p}`);
}

function setOrderStatus(data, order, status) {
  const was = order.status;
  order.status = status;
  order.history = order.history || [];
  order.history.push({ status, at: new Date().toISOString() });
  if (status === 'completed') order.paymentStatus = 'paid_offline';
  if (status === 'cancelled' && was !== 'cancelled') {
    for (const l of order.items) { const it = data.items.find(i => i.id === l.itemId); if (it && it.stock !== null) it.stock += l.qty; }
    if (order.couponCode) {
      const c = data.coupons.find(x => x.storeId === order.storeId && x.code === order.couponCode);
      if (c) {
        if (c.usedCount > 0) c.usedCount -= 1;
        if (order.couponIdentity && Array.isArray(c.redeemedBy)) {
          const idx = c.redeemedBy.indexOf(order.couponIdentity);
          if (idx >= 0) c.redeemedBy.splice(idx, 1);
        }
      }
    }
    if (order.loyaltyEarned && order.customerId) {
      const customer = data.users.find(u => u.id === order.customerId);
      if (customer) customer.loyaltyPoints = Math.max(0, (customer.loyaltyPoints || 0) - order.loyaltyEarned);
      order.loyaltyEarned = 0;
    }
    order.paymentStatus = 'cancelled';
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res, url) {
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(405, { ...securityHeaders(req), Allow: 'GET, HEAD' });
    return res.end();
  }
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { pathname = '/'; }
  const file = pathname === '/' ? 'index.html' : pathname.slice(1);
  const full = path.normalize(path.join(PUBLIC, file));
  const insidePublic = full === PUBLIC || full.startsWith(PUBLIC + path.sep);
  if (!insidePublic || !fs.existsSync(full) || fs.statSync(full).isDirectory() || !MIME[path.extname(full)]) {
    // SPA fallback (also the answer for traversal attempts: never files
    // outside public/, never directory listings, never source code).
    const index = path.join(PUBLIC, 'index.html');
    const html = fs.readFileSync(index);
    res.writeHead(200, { ...securityHeaders(req), 'Content-Type': MIME['.html'], 'Content-Length': html.length, 'Cache-Control': 'no-cache' });
    return res.end(req.method === 'HEAD' ? undefined : html);
  }
  const content = fs.readFileSync(full);
  res.writeHead(200, { ...securityHeaders(req), 'Content-Type': MIME[path.extname(full)], 'Content-Length': content.length, 'Cache-Control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : content);
}

const server = http.createServer(async (req, res) => {
  currentReq = req;
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      // Preflight: only echoes CORS headers for allowlisted origins.
      const headers = securityHeaders(req);
      if (headers['Access-Control-Allow-Origin']) {
        headers['Access-Control-Allow-Methods'] = 'GET, POST, PATCH, DELETE, OPTIONS';
        headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
        headers['Access-Control-Max-Age'] = '600';
      }
      res.writeHead(204, headers);
      return res.end();
    }
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else serveStatic(req, res, url);
  } catch (e) {
    if (res.headersSent) return res.end();
    if (e.status && e.status < 500) return fail(res, e.status, e.code || 'error', e.message);
    console.error('[error]', e); // details stay in server logs, not responses
    return fail(res, 500, 'internal_error', 'Internal server error');
  }
});
server.headersTimeout = 30e3;
server.requestTimeout = 60e3;
if (require.main === module) {
  const data = db.load();
  if (db.IS_PRODUCTION && data.users.some(u => /@demo\.local$/.test(u.email)))
    console.warn('[security] WARNING: demo accounts (@demo.local, publicly known passwords) exist in this production database. Delete or re-password them before real use.');
  server.listen(PORT, () => console.log(`Store Management White-Label App running at http://localhost:${PORT}${db.DEMO_MODE ? ' (demo mode)' : ''}`));
}
module.exports = { server };
