'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const { hashPassword, verifyPassword, newToken, newId, publicUser } = require('./auth');
const { TEMPLATES } = require('./templates');
const { makeStore } = require('./seed');
const payments = require('./payments');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, '..', 'public');
const ORDER_STATUSES = ['pending', 'confirmed', 'preparing', 'ready', 'completed', 'cancelled'];
const BOOKING_STATUSES = ['pending', 'confirmed', 'completed', 'cancelled', 'no_show'];
const ROLES = ['platform_admin', 'store_admin', 'staff', 'customer'];

const send = (res, status, body) => {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
};
const fail = (res, status, code, message) => send(res, status, { error: { code, message } });
const round2 = (n) => Math.round(n * 100) / 100;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) reject(new Error('Body too large')); });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function currentUser(req, data) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return null;
  const session = data.sessions.find(s => s.token === token && new Date(s.expiresAt) > new Date());
  return session ? data.users.find(u => u.id === session.userId) || null : null;
}
const isPlatform = (u) => u && u.role === 'platform_admin';
function canManage(u, store) {
  if (!u || !store) return false;
  return isPlatform(u) || store.ownerId === u.id || (u.storeIds || []).includes(store.id);
}
function canAdmin(u, store) { return canManage(u, store) && u.role !== 'customer'; }
const str = (v, max = 200) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const num = (v, fallback = 0) => Number.isFinite(Number(v)) ? Number(v) : fallback;

async function handleApi(req, res, url) {
  const data = db.load();
  const user = currentUser(req, data);
  const method = req.method;
  const p = url.pathname;
  const body = ['POST', 'PATCH', 'PUT'].includes(method) ? await readBody(req) : {};
  const needAuth = () => { if (!user) { fail(res, 401, 'unauthorized', 'Login required'); return false; } return true; };
  const storeById = (id) => data.stores.find(s => s.id === id);
  const needStoreAdmin = (store) => {
    if (!store) { fail(res, 404, 'not_found', 'Store not found'); return false; }
    if (!needAuth()) return false;
    if (!canAdmin(user, store)) { fail(res, 403, 'forbidden', 'You do not manage this store'); return false; }
    return true;
  };

  // ---------- health / meta ----------
  if (p === '/api/health' && method === 'GET')
    return send(res, 200, { ok: true, service: 'store-management-white-label-app', time: new Date().toISOString(), stores: data.stores.length });
  if (p === '/api/templates' && method === 'GET')
    return send(res, 200, { templates: Object.entries(TEMPLATES).map(([type, t]) => ({ type, ...t, sampleItems: undefined })) });

  // ---------- auth ----------
  if (p === '/api/auth/register' && method === 'POST') {
    const name = str(body.name), email = str(body.email).toLowerCase(), password = String(body.password || '');
    const role = ['customer', 'store_admin'].includes(body.role) ? body.role : 'customer';
    if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'validation', 'Valid name and email are required');
    if (password.length < 8) return fail(res, 400, 'validation', 'Password must be at least 8 characters');
    if (data.users.some(u => u.email === email)) return fail(res, 409, 'conflict', 'Email already registered');
    const u = { id: newId('user'), name, email, passwordHash: hashPassword(password), role, storeIds: [], phone: str(body.phone, 30), loyaltyPoints: 0, notes: '', createdAt: new Date().toISOString() };
    data.users.push(u);
    const token = newToken();
    data.sessions.push({ token, userId: u.id, expiresAt: new Date(Date.now() + 30 * 864e5).toISOString() });
    db.save();
    return send(res, 201, { token, user: publicUser(u) });
  }
  if (p === '/api/auth/login' && method === 'POST') {
    const email = str(body.email).toLowerCase();
    const u = data.users.find(x => x.email === email);
    if (!u || !verifyPassword(body.password || '', u.passwordHash)) return fail(res, 401, 'invalid_credentials', 'Invalid email or password');
    const token = newToken();
    data.sessions.push({ token, userId: u.id, expiresAt: new Date(Date.now() + 30 * 864e5).toISOString() });
    db.save();
    return send(res, 200, { token, user: publicUser(u) });
  }
  if (p === '/api/auth/logout' && method === 'POST') {
    const token = (req.headers.authorization || '').slice(7);
    data.sessions = data.sessions.filter(s => s.token !== token);
    db.save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/auth/me' && method === 'GET') {
    if (!needAuth()) return;
    return send(res, 200, { user: publicUser(user) });
  }
  if (p === '/api/profile' && method === 'PATCH') {
    if (!needAuth()) return;
    if (body.name !== undefined) user.name = str(body.name) || user.name;
    if (body.phone !== undefined) user.phone = str(body.phone, 30);
    db.save();
    return send(res, 200, { user: publicUser(user) });
  }

  // ---------- stores ----------
  if (p === '/api/stores' && method === 'GET') {
    let stores = data.stores;
    if (url.searchParams.get('mine') === '1') {
      if (!needAuth()) return;
      stores = isPlatform(user) ? stores : stores.filter(s => canManage(user, s));
    } else {
      stores = stores.filter(s => s.active);
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const type = url.searchParams.get('type');
      if (q) stores = stores.filter(s => `${s.name} ${s.tagline} ${s.contact.city}`.toLowerCase().includes(q));
      if (type) stores = stores.filter(s => s.type === type);
    }
    return send(res, 200, { stores });
  }
  if (p === '/api/stores' && method === 'POST') {
    if (!needAuth()) return;
    if (!['platform_admin', 'store_admin'].includes(user.role)) return fail(res, 403, 'forbidden', 'Only store admins can onboard a store');
    const type = TEMPLATES[body.type] ? body.type : 'generic';
    const name = str(body.name, 80);
    if (!name) return fail(res, 400, 'validation', 'Store name is required');
    const store = makeStore(type, name, user.id);
    if (body.tagline) store.tagline = str(body.tagline, 120);
    if (body.city) store.contact.city = str(body.city, 60);
    if (body.phone) store.contact.phone = str(body.phone, 30);
    if (body.currency) store.currency = str(body.currency, 8).toUpperCase();
    if (body.branding) store.branding = { ...store.branding, ...body.branding };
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
    if (!store || (!store.active && !canManage(user, store))) return fail(res, 404, 'not_found', 'Store not found');
    return send(res, 200, { store });
  }
  if (m && method === 'PATCH') {
    const store = storeById(m[1]);
    if (!needStoreAdmin(store)) return;
    for (const k of ['name', 'tagline', 'currency', 'active']) if (body[k] !== undefined) store[k] = body[k];
    if (body.taxRate !== undefined) store.taxRate = Math.max(0, Math.min(50, num(body.taxRate)));
    for (const k of ['branding', 'terminology', 'modules', 'contact', 'hours', 'settings', 'payment'])
      if (body[k] && typeof body[k] === 'object') store[k] = { ...store[k], ...body[k] };
    if (Array.isArray(body.fulfilment)) store.fulfilment = body.fulfilment.filter(f => ['delivery', 'pickup', 'dine_in', 'in_store', 'appointment'].includes(f));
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
    if (!store) return fail(res, 404, 'not_found', 'Store not found');
    const all = url.searchParams.get('all') === '1' && canAdmin(user, store);
    return send(res, 200, {
      categories: data.categories.filter(c => c.storeId === store.id && (all || c.active)),
      items: data.items.filter(i => i.storeId === store.id && (all || i.active)),
    });
  }
  m = p.match(/^\/api\/stores\/([^/]+)\/categories$/);
  if (m && method === 'POST') {
    const store = storeById(m[1]);
    if (!needStoreAdmin(store)) return;
    if (!str(body.name)) return fail(res, 400, 'validation', 'Category name is required');
    const c = { id: newId('cat'), storeId: store.id, name: str(body.name, 60), sortOrder: data.categories.filter(x => x.storeId === store.id).length, active: body.active !== false };
    data.categories.push(c); db.save();
    return send(res, 201, { category: c });
  }
  m = p.match(/^\/api\/categories\/([^/]+)$/);
  if (m && ['PATCH', 'DELETE'].includes(method)) {
    const c = data.categories.find(x => x.id === m[1]);
    if (!c) return fail(res, 404, 'not_found', 'Category not found');
    if (!needStoreAdmin(storeById(c.storeId))) return;
    if (method === 'DELETE') { data.categories = data.categories.filter(x => x.id !== c.id); db.save(); return send(res, 200, { ok: true }); }
    if (body.name !== undefined) c.name = str(body.name, 60) || c.name;
    if (body.active !== undefined) c.active = Boolean(body.active);
    if (body.sortOrder !== undefined) c.sortOrder = num(body.sortOrder);
    db.save();
    return send(res, 200, { category: c });
  }
  m = p.match(/^\/api\/stores\/([^/]+)\/items$/);
  if (m && method === 'POST') {
    const store = storeById(m[1]);
    if (!needStoreAdmin(store)) return;
    if (!str(body.name) || num(body.price, -1) < 0) return fail(res, 400, 'validation', 'Item name and a non-negative price are required');
    const item = {
      id: newId('item'), storeId: store.id, categoryId: body.categoryId || null,
      name: str(body.name, 100), description: str(body.description, 500), price: round2(num(body.price)),
      durationMins: body.durationMins === null || body.durationMins === '' || body.durationMins === undefined ? null : num(body.durationMins),
      stock: body.stock === null || body.stock === '' || body.stock === undefined ? null : Math.max(0, Math.floor(num(body.stock))),
      sku: str(body.sku, 40), icon: str(body.icon, 8) || TEMPLATES[store.type]?.icon || '🧰',
      variants: Array.isArray(body.variants) ? body.variants : [],
      addons: Array.isArray(body.addons) ? body.addons : [],
      active: body.active !== false, createdAt: new Date().toISOString(),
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
    item.stock = body.set !== undefined ? Math.max(0, Math.floor(num(body.set))) : Math.max(0, item.stock + Math.floor(num(body.delta)));
    db.save();
    return send(res, 200, { item });
  }
  m = p.match(/^\/api\/items\/([^/]+)$/);
  if (m && ['PATCH', 'DELETE'].includes(method)) {
    const item = data.items.find(x => x.id === m[1]);
    if (!item) return fail(res, 404, 'not_found', 'Item not found');
    if (!needStoreAdmin(storeById(item.storeId))) return;
    if (method === 'DELETE') { data.items = data.items.filter(x => x.id !== item.id); db.save(); return send(res, 200, { ok: true }); }
    for (const k of ['name', 'description', 'sku', 'icon', 'categoryId']) if (body[k] !== undefined) item[k] = body[k];
    if (body.price !== undefined) item.price = Math.max(0, round2(num(body.price)));
    if (body.durationMins !== undefined) item.durationMins = body.durationMins === null || body.durationMins === '' ? null : num(body.durationMins);
    if (body.stock !== undefined) item.stock = body.stock === null || body.stock === '' ? null : Math.max(0, Math.floor(num(body.stock)));
    if (body.active !== undefined) item.active = Boolean(body.active);
    if (Array.isArray(body.variants)) item.variants = body.variants;
    if (Array.isArray(body.addons)) item.addons = body.addons;
    db.save();
    return send(res, 200, { item });
  }

  // ---------- staff ----------
  m = p.match(/^\/api\/stores\/([^/]+)\/staff$/);
  if (m && method === 'GET') {
    const store = storeById(m[1]);
    if (!store) return fail(res, 404, 'not_found', 'Store not found');
    const all = canAdmin(user, store);
    return send(res, 200, { staff: data.staff.filter(s => s.storeId === store.id && (all || s.active)) });
  }
  if (m && method === 'POST') {
    const store = storeById(m[1]);
    if (!needStoreAdmin(store)) return;
    if (!str(body.name)) return fail(res, 400, 'validation', 'Staff name is required');
    const s = { id: newId('staff'), storeId: store.id, name: str(body.name, 80), title: str(body.title, 80), email: str(body.email, 120), phone: str(body.phone, 30), specialties: Array.isArray(body.specialties) ? body.specialties : str(body.specialties).split(',').map(x => x.trim()).filter(Boolean), active: body.active !== false };
    data.staff.push(s); db.save();
    return send(res, 201, { staff: s });
  }
  m = p.match(/^\/api\/staff\/([^/]+)$/);
  if (m && ['PATCH', 'DELETE'].includes(method)) {
    const s = data.staff.find(x => x.id === m[1]);
    if (!s) return fail(res, 404, 'not_found', 'Staff member not found');
    if (!needStoreAdmin(storeById(s.storeId))) return;
    if (method === 'DELETE') { data.staff = data.staff.filter(x => x.id !== s.id); db.save(); return send(res, 200, { ok: true }); }
    for (const k of ['name', 'title', 'email', 'phone']) if (body[k] !== undefined) s[k] = str(body[k], 120);
    if (body.specialties !== undefined) s.specialties = Array.isArray(body.specialties) ? body.specialties : str(body.specialties).split(',').map(x => x.trim()).filter(Boolean);
    if (body.active !== undefined) s.active = Boolean(body.active);
    db.save();
    return send(res, 200, { staff: s });
  }

  // ---------- coupons ----------
  const findCoupon = (storeId, code) => data.coupons.find(c => c.storeId === storeId && c.code.toUpperCase() === str(code, 40).toUpperCase());
  const couponDiscount = (coupon, subtotal) => {
    if (!coupon || !coupon.active) return { error: 'Coupon is not active' };
    if (coupon.expiresAt && coupon.expiresAt < new Date().toISOString().slice(0, 10)) return { error: 'Coupon has expired' };
    if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) return { error: 'Coupon usage limit reached' };
    if (subtotal < (coupon.minOrder || 0)) return { error: `Coupon needs a minimum order of ${coupon.minOrder}` };
    const discount = coupon.type === 'percent' ? round2(subtotal * coupon.value / 100) : Math.min(coupon.value, subtotal);
    return { discount };
  };
  if (p === '/api/coupons/validate' && method === 'POST') {
    const store = storeById(body.storeId);
    if (!store) return fail(res, 404, 'not_found', 'Store not found');
    const coupon = findCoupon(store.id, body.code);
    if (!coupon) return fail(res, 404, 'not_found', 'Coupon not found');
    const r = couponDiscount(coupon, num(body.subtotal));
    if (r.error) return fail(res, 400, 'validation', r.error);
    return send(res, 200, { coupon: { code: coupon.code, type: coupon.type, value: coupon.value }, discount: r.discount });
  }
  m = p.match(/^\/api\/stores\/([^/]+)\/coupons$/);
  if (m && method === 'GET') {
    const store = storeById(m[1]);
    if (!needStoreAdmin(store)) return;
    return send(res, 200, { coupons: data.coupons.filter(c => c.storeId === store.id) });
  }
  if (m && method === 'POST') {
    const store = storeById(m[1]);
    if (!needStoreAdmin(store)) return;
    if (!str(body.code) || num(body.value, -1) <= 0) return fail(res, 400, 'validation', 'Coupon code and positive value are required');
    if (findCoupon(store.id, body.code)) return fail(res, 409, 'conflict', 'Coupon code already exists for this store');
    const c = { id: newId('cpn'), storeId: store.id, code: str(body.code, 40).toUpperCase(), type: body.type === 'flat' ? 'flat' : 'percent', value: num(body.value), minOrder: num(body.minOrder), active: body.active !== false, expiresAt: body.expiresAt || null, usageLimit: body.usageLimit ? num(body.usageLimit) : null, usedCount: 0 };
    data.coupons.push(c); db.save();
    return send(res, 201, { coupon: c });
  }
  m = p.match(/^\/api\/coupons\/([^/]+)$/);
  if (m && ['PATCH', 'DELETE'].includes(method)) {
    const c = data.coupons.find(x => x.id === m[1]);
    if (!c) return fail(res, 404, 'not_found', 'Coupon not found');
    if (!needStoreAdmin(storeById(c.storeId))) return;
    if (method === 'DELETE') { data.coupons = data.coupons.filter(x => x.id !== c.id); db.save(); return send(res, 200, { ok: true }); }
    for (const k of ['type', 'expiresAt']) if (body[k] !== undefined) c[k] = body[k];
    for (const k of ['value', 'minOrder', 'usageLimit']) if (body[k] !== undefined) c[k] = num(body[k]);
    if (body.active !== undefined) c.active = Boolean(body.active);
    db.save();
    return send(res, 200, { coupon: c });
  }

  // ---------- orders ----------
  if (p === '/api/orders' && method === 'POST') {
    const store = storeById(body.storeId);
    if (!store || !store.active) return fail(res, 404, 'not_found', 'Store not found');
    if (!store.modules.orders) return fail(res, 400, 'validation', 'Orders are disabled for this store');
    const lines = Array.isArray(body.items) ? body.items : [];
    if (!lines.length) return fail(res, 400, 'validation', 'Order needs at least one item');
    const fulfilment = store.fulfilment.includes(body.fulfilment) ? body.fulfilment : store.fulfilment[0];
    const paymentMethod = ['pay_at_store', 'cash_on_delivery'].includes(body.paymentMethod) ? body.paymentMethod : 'pay_at_store';
    const snap = [];
    for (const line of lines) {
      const item = data.items.find(i => i.id === line.itemId && i.storeId === store.id && i.active);
      if (!item) return fail(res, 400, 'validation', 'One or more items are unavailable');
      const qty = Math.max(1, Math.floor(num(line.qty, 1)));
      if (item.stock !== null && item.stock < qty) return fail(res, 409, 'conflict', `Only ${item.stock} left of ${item.name}`);
      const addons = (Array.isArray(line.addons) ? line.addons : []).map(a => ({ name: str(a.name, 60), price: Math.max(0, num(a.price)) }));
      snap.push({ itemId: item.id, name: item.name, price: item.price, qty, addons });
    }
    const subtotal = round2(snap.reduce((s, l) => s + (l.price + l.addons.reduce((a, x) => a + x.price, 0)) * l.qty, 0));
    if (store.settings.minOrder && subtotal < store.settings.minOrder && fulfilment === 'delivery')
      return fail(res, 400, 'validation', `Minimum delivery order is ${store.settings.minOrder}`);
    let discount = 0, coupon = null;
    if (body.couponCode) {
      coupon = findCoupon(store.id, body.couponCode);
      if (!coupon) return fail(res, 404, 'not_found', 'Coupon not found');
      const r = couponDiscount(coupon, subtotal);
      if (r.error) return fail(res, 400, 'validation', r.error);
      discount = r.discount;
    }
    const tax = round2((subtotal - discount) * store.taxRate / 100);
    const deliveryFee = fulfilment === 'delivery' && subtotal - discount < (store.settings.freeDeliveryAbove || Infinity) ? (store.settings.deliveryFee || 0) : 0;
    const order = {
      id: newId('order'), number: `ORD-${1001 + data.orders.length}`, storeId: store.id,
      customerId: user ? user.id : null,
      customerName: str(body.customerName) || (user ? user.name : 'Guest'),
      customerPhone: str(body.customerPhone, 30) || (user ? user.phone : ''),
      items: snap, subtotal, discount, tax, deliveryFee,
      total: round2(subtotal - discount + tax + deliveryFee),
      fulfilment, paymentMethod, paymentStatus: 'pending_offline', paymentId: null,
      status: 'pending', couponCode: coupon ? coupon.code : null,
      address: str(body.address, 300), notes: str(body.notes, 300),
      history: [{ status: 'pending', at: new Date().toISOString() }], createdAt: new Date().toISOString(),
    };
    for (const l of snap) { const it = data.items.find(i => i.id === l.itemId); if (it && it.stock !== null) it.stock -= l.qty; }
    if (coupon) coupon.usedCount += 1;
    if (user && store.modules.loyalty) user.loyaltyPoints = (user.loyaltyPoints || 0) + Math.floor(order.total / 10);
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
    setOrderStatus(data, order, body.status);
    db.save();
    return send(res, 200, { order });
  }
  m = p.match(/^\/api\/orders\/([^/]+)\/cancel$/);
  if (m && method === 'POST') {
    const order = data.orders.find(o => o.id === m[1]);
    if (!order) return fail(res, 404, 'not_found', 'Order not found');
    if (!needAuth()) return;
    if (!(order.customerId === user.id || canAdmin(user, storeById(order.storeId)))) return fail(res, 403, 'forbidden', 'Cannot cancel this order');
    if (['completed', 'cancelled'].includes(order.status)) return fail(res, 409, 'conflict', `Order is already ${order.status}`);
    setOrderStatus(data, order, 'cancelled');
    db.save();
    return send(res, 200, { order });
  }
  m = p.match(/^\/api\/orders\/([^/]+)$/);
  if (m && method === 'GET') {
    const order = data.orders.find(o => o.id === m[1]);
    if (!order) return fail(res, 404, 'not_found', 'Order not found');
    if (!needAuth()) return;
    if (!(order.customerId === user.id || canAdmin(user, storeById(order.storeId)))) return fail(res, 403, 'forbidden', 'Cannot view this order');
    return send(res, 200, { order });
  }

  // ---------- bookings ----------
  if (p === '/api/bookings' && method === 'POST') {
    const store = storeById(body.storeId);
    if (!store || !store.active) return fail(res, 404, 'not_found', 'Store not found');
    if (!store.modules.bookings) return fail(res, 400, 'validation', 'Bookings are disabled for this store');
    const date = str(body.date, 10), time = str(body.time, 5);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return fail(res, 400, 'validation', 'Booking date (YYYY-MM-DD) and time (HH:MM) are required');
    if (date < new Date().toISOString().slice(0, 10)) return fail(res, 400, 'validation', 'Booking date cannot be in the past');
    const item = body.itemId ? data.items.find(i => i.id === body.itemId && i.storeId === store.id) : null;
    const member = body.staffId ? data.staff.find(s => s.id === body.staffId && s.storeId === store.id && s.active) : null;
    if (member && data.bookings.some(b => b.staffId === member.id && b.date === date && b.time === time && !['cancelled', 'no_show'].includes(b.status)))
      return fail(res, 409, 'conflict', `${member.name} is already booked at ${time} on ${date}`);
    const booking = {
      id: newId('book'), number: `BKG-${2001 + data.bookings.length}`, storeId: store.id,
      customerId: user ? user.id : null,
      customerName: str(body.customerName) || (user ? user.name : 'Guest'),
      customerPhone: str(body.customerPhone, 30) || (user ? user.phone : ''),
      itemId: item ? item.id : null, itemName: item ? item.name : str(body.itemName, 80) || `${store.terminology.booking}`,
      staffId: member ? member.id : null, staffName: member ? member.name : '',
      date, time, guests: Math.max(1, Math.floor(num(body.guests, 1))),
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
    booking.status = body.status; db.save();
    return send(res, 200, { booking });
  }
  m = p.match(/^\/api\/bookings\/([^/]+)\/cancel$/);
  if (m && method === 'POST') {
    const booking = data.bookings.find(b => b.id === m[1]);
    if (!booking) return fail(res, 404, 'not_found', 'Booking not found');
    if (!needAuth()) return;
    if (!(booking.customerId === user.id || canAdmin(user, storeById(booking.storeId)))) return fail(res, 403, 'forbidden', 'Cannot cancel this booking');
    if (['completed', 'cancelled'].includes(booking.status)) return fail(res, 409, 'conflict', `Booking is already ${booking.status}`);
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
    if (!storeById(body.storeId)) return fail(res, 404, 'not_found', 'Store not found');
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
      return { ...publicUser(u), orderCount: orders.length, totalSpent: round2(orders.filter(o => o.status !== 'cancelled').reduce((s, o) => s + o.total, 0)), lastOrderAt: orders.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.createdAt || null };
    }).filter(Boolean);
    return send(res, 200, { customers });
  }
  m = p.match(/^\/api\/admin\/customers\/([^/]+)$/);
  if (m && method === 'PATCH') {
    if (!needAuth()) return;
    if (!['platform_admin', 'store_admin', 'staff'].includes(user.role)) return fail(res, 403, 'forbidden', 'Admins only');
    const target = data.users.find(u => u.id === m[1]);
    if (!target) return fail(res, 404, 'not_found', 'Customer not found');
    if (body.notes !== undefined) target.notes = str(body.notes, 500);
    if (body.loyaltyDelta !== undefined) target.loyaltyPoints = Math.max(0, (target.loyaltyPoints || 0) + Math.floor(num(body.loyaltyDelta)));
    if (body.loyaltyPoints !== undefined) target.loyaltyPoints = Math.max(0, Math.floor(num(body.loyaltyPoints)));
    db.save();
    return send(res, 200, { customer: publicUser(target) });
  }

  // ---------- payments (adapter ready for future development) ----------
  if (p === '/api/payments/config' && method === 'GET') return send(res, 200, { payment: payments.config() });
  if (p === '/api/payments/intent' && method === 'POST') {
    if (!needAuth()) return;
    if (['pay_at_store', 'cash_on_delivery'].includes(body.method)) {
      const payment = { id: newId('pay'), storeId: body.storeId || null, orderId: body.orderId || null, method: body.method, amount: round2(num(body.amount)), currency: body.currency || payments.config().currency, status: 'pending_offline', provider: null, createdAt: new Date().toISOString() };
      data.payments.push(payment); db.save();
      return send(res, 201, { payment, message: 'Offline payment recorded; collect at fulfilment.' });
    }
    const r = await payments.createIntent(body);
    return send(res, r.status, r.body);
  }
  if (p === '/api/payments/webhook' && method === 'POST') {
    const r = await payments.handleWebhook({ headers: req.headers, body });
    return send(res, r.status, r.body);
  }
  m = p.match(/^\/api\/payments\/([^/]+)\/refund$/);
  if (m && method === 'POST') {
    if (!needAuth()) return;
    if (!['platform_admin', 'store_admin'].includes(user.role)) return fail(res, 403, 'forbidden', 'Admins only');
    const r = await payments.refund({ paymentId: m[1], amount: body.amount });
    return send(res, r.status, r.body);
  }
  if (p === '/api/payments' && method === 'GET') {
    const store = storeById(url.searchParams.get('storeId'));
    if (!needStoreAdmin(store)) return;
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
    if (order.couponCode) { const c = data.coupons.find(x => x.storeId === order.storeId && x.code === order.couponCode); if (c && c.usedCount > 0) c.usedCount -= 1; }
    order.paymentStatus = 'cancelled';
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res, url) {
  let file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.normalize(path.join(PUBLIC, file));
  if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    // SPA fallback
    const index = path.join(PUBLIC, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    return res.end(fs.readFileSync(index));
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(fs.readFileSync(full));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
    else serveStatic(req, res, url);
  } catch (e) {
    fail(res, e.status || 500, 'error', e.message || 'Internal error');
  }
});
if (require.main === module) {
  db.load();
  server.listen(PORT, () => console.log(`Store Management White-Label App running at http://localhost:${PORT}`));
}
module.exports = { server };
