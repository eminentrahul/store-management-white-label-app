'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3199;
const BASE = `http://127.0.0.1:${PORT}`;
let server, dataFile, adminToken, customerToken, salon, restaurant;

async function req(method, p, { token, body } = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

before(async () => {
  dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'storeos-')), 'db.json');
  server = spawn(process.execPath, ['server/index.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), DATA_FILE: dataFile, NODE_ENV: 'development', SEED_DEMO: 'true', PAYMENT_PROVIDER: '', PAYMENT_API_KEY: '', PAYMENT_WEBHOOK_SECRET: '' },
    stdio: 'pipe',
  });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) break; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
});
after(() => { server.kill(); fs.rmSync(path.dirname(dataFile), { recursive: true, force: true }); });

test('health + seeded stores (salon, restaurant, retail)', async () => {
  const h = await req('GET', '/api/health');
  assert.equal(h.status, 200); assert.equal(h.data.ok, true);
  const { data } = await req('GET', '/api/stores');
  assert.ok(data.stores.length >= 3);
  salon = data.stores.find(s => s.type === 'salon');
  restaurant = data.stores.find(s => s.type === 'restaurant');
  assert.ok(salon && restaurant && data.stores.some(s => s.type === 'retail'));
  assert.equal(salon.terminology.catalog, 'Services');
  assert.equal(restaurant.terminology.catalog, 'Menu');
});

test('auth: login demo users, reject bad password, register', async () => {
  const bad = await req('POST', '/api/auth/login', { body: { email: 'admin@demo.local', password: 'wrong-password' } });
  assert.equal(bad.status, 401);
  const admin = await req('POST', '/api/auth/login', { body: { email: 'admin@demo.local', password: 'Admin123!' } });
  assert.equal(admin.status, 200); assert.equal(admin.data.user.role, 'platform_admin');
  assert.equal(admin.data.user.passwordHash, undefined);
  adminToken = admin.data.token;
  const cust = await req('POST', '/api/auth/login', { body: { email: 'customer@demo.local', password: 'Customer123!' } });
  customerToken = cust.data.token;
  const reg = await req('POST', '/api/auth/register', { body: { name: 'Test User', email: 'test@example.com', password: 'TestPass123' } });
  assert.equal(reg.status, 201); assert.equal(reg.data.user.role, 'customer');
  const dup = await req('POST', '/api/auth/register', { body: { name: 'Test User', email: 'test@example.com', password: 'TestPass123' } });
  assert.equal(dup.status, 409);
  const me = await req('GET', '/api/auth/me', { token: customerToken });
  assert.equal(me.data.user.email, 'customer@demo.local');
  const anon = await req('GET', '/api/auth/me');
  assert.equal(anon.status, 401);
});

test('authorization: customers cannot create stores or edit catalog', async () => {
  const create = await req('POST', '/api/stores', { token: customerToken, body: { name: 'Nope', type: 'salon' } });
  assert.equal(create.status, 403);
  const item = await req('POST', `/api/stores/${salon.id}/items`, { token: customerToken, body: { name: 'X', price: 10 } });
  assert.equal(item.status, 403);
});

test('store creation from template + white-label modification', async () => {
  const { status, data } = await req('POST', '/api/stores', {
    token: adminToken, body: { name: 'Bloom Beauty Lounge', type: 'salon', city: 'Pune' } });
  assert.equal(status, 201);
  assert.equal(data.store.terminology.booking, 'Appointment');
  assert.equal(data.store.modules.bookings, true);
  const catalog = await req('GET', `/api/stores/${data.store.id}/catalog`);
  assert.ok(catalog.data.categories.length >= 3);
  assert.ok(catalog.data.items.length >= 3, 'starter catalog seeded');
  const patched = await req('PATCH', `/api/stores/${data.store.id}`, {
    token: adminToken,
    body: { branding: { primary: '#123456', logoInitials: 'BB' }, terminology: { catalog: 'Treatments' }, modules: { coupons: false }, taxRate: 18 } });
  assert.equal(patched.data.store.branding.primary, '#123456');
  assert.equal(patched.data.store.terminology.catalog, 'Treatments');
  assert.equal(patched.data.store.modules.coupons, false);
  assert.equal(patched.data.store.modules.bookings, true, 'other modules preserved');
});

test('catalog CRUD + inventory adjustment', async () => {
  const cat = await req('POST', `/api/stores/${restaurant.id}/categories`, { token: adminToken, body: { name: 'Specials' } });
  assert.equal(cat.status, 201);
  const item = await req('POST', `/api/stores/${restaurant.id}/items`, {
    token: adminToken, body: { name: 'Test Thali', price: 299, categoryId: cat.data.category.id, stock: 5 } });
  assert.equal(item.status, 201);
  const id = item.data.item.id;
  const upd = await req('PATCH', `/api/items/${id}`, { token: adminToken, body: { price: 349 } });
  assert.equal(upd.data.item.price, 349);
  const adj = await req('POST', `/api/items/${id}/adjust-stock`, { token: adminToken, body: { delta: 10 } });
  assert.equal(adj.data.item.stock, 15);
  const del = await req('DELETE', `/api/items/${id}`, { token: adminToken });
  assert.equal(del.status, 200);
  const invalid = await req('POST', `/api/stores/${restaurant.id}/items`, { token: adminToken, body: { name: '', price: -1 } });
  assert.equal(invalid.status, 400);
});

test('coupon validation + order placement, totals, stock, status flow, cancel restores', async () => {
  const catalog = await req('GET', `/api/stores/${restaurant.id}/catalog`);
  const dish = catalog.data.items.find(i => i.stock > 2);
  const coupon = await req('POST', '/api/coupons/validate', { body: { storeId: restaurant.id, code: 'WELCOME10', subtotal: 500 } });
  assert.equal(coupon.status, 200); assert.equal(coupon.data.discount, 50);
  const badCoupon = await req('POST', '/api/coupons/validate', { body: { storeId: restaurant.id, code: 'NOPE', subtotal: 500 } });
  assert.equal(badCoupon.status, 404);

  const stockBefore = dish.stock;
  const placed = await req('POST', '/api/orders', {
    token: customerToken,
    body: { storeId: restaurant.id, items: [{ itemId: dish.id, qty: 2 }], fulfilment: 'pickup',
      paymentMethod: 'pay_at_store', couponCode: 'WELCOME10', customerName: 'Rahul Customer' } });
  assert.equal(placed.status, 201);
  const o = placed.data.order;
  assert.equal(o.subtotal, dish.price * 2);
  assert.equal(o.discount, Math.round(o.subtotal * 10) / 100);
  assert.equal(o.total, Math.round((o.subtotal - o.discount + o.tax + o.deliveryFee) * 100) / 100);
  assert.equal(o.status, 'pending'); assert.equal(o.paymentStatus, 'pending_offline');

  const after1 = await req('GET', `/api/stores/${restaurant.id}/catalog?all=1`, { token: adminToken });
  assert.equal(after1.data.items.find(i => i.id === dish.id).stock, stockBefore - 2);

  for (const status of ['confirmed', 'preparing', 'ready', 'completed']) {
    const r = await req('PATCH', `/api/orders/${o.id}/status`, { token: adminToken, body: { status } });
    assert.equal(r.data.order.status, status);
  }
  const done = await req('GET', `/api/orders/${o.id}`, { token: customerToken });
  assert.equal(done.data.order.paymentStatus, 'paid_offline');
  const cancelDone = await req('POST', `/api/orders/${o.id}/cancel`, { token: customerToken });
  assert.equal(cancelDone.status, 409);

  const placed2 = await req('POST', '/api/orders', {
    token: customerToken, body: { storeId: restaurant.id, items: [{ itemId: dish.id, qty: 1 }], fulfilment: 'pickup' } });
  const cancelled = await req('POST', `/api/orders/${placed2.data.order.id}/cancel`, { token: customerToken });
  assert.equal(cancelled.data.order.status, 'cancelled');
  const after2 = await req('GET', `/api/stores/${restaurant.id}/catalog?all=1`, { token: adminToken });
  assert.equal(after2.data.items.find(i => i.id === dish.id).stock, stockBefore - 2, 'cancel restored stock');
});

test('booking flow + double-booking conflict', async () => {
  const staff = await req('GET', `/api/stores/${salon.id}/staff`);
  assert.ok(staff.data.staff.length >= 1);
  const date = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
  const body = { storeId: salon.id, staffId: staff.data.staff[0].id, date, time: '10:00', customerName: 'Rahul Customer' };
  const booked = await req('POST', '/api/bookings', { token: customerToken, body });
  assert.equal(booked.status, 201); assert.equal(booked.data.booking.status, 'pending');
  const clash = await req('POST', '/api/bookings', { token: customerToken, body });
  assert.equal(clash.status, 409);
  const confirmed = await req('PATCH', `/api/bookings/${booked.data.booking.id}/status`, { token: adminToken, body: { status: 'confirmed' } });
  assert.equal(confirmed.data.booking.status, 'confirmed');
  const mine = await req('GET', '/api/bookings?mine=1', { token: customerToken });
  assert.ok(mine.data.bookings.some(b => b.id === booked.data.booking.id));
});

test('admin overview/reports + customers CRM', async () => {
  const r = await req('GET', `/api/admin/overview?storeId=${restaurant.id}`, { token: adminToken });
  assert.equal(r.status, 200);
  assert.ok(r.data.kpis.revenue > 0);
  assert.equal(r.data.salesByDay.length, 7);
  assert.ok(Array.isArray(r.data.topItems));
  const forbidden = await req('GET', `/api/admin/overview?storeId=${restaurant.id}`, { token: customerToken });
  assert.equal(forbidden.status, 403);
  const customers = await req('GET', `/api/admin/customers?storeId=${restaurant.id}`, { token: adminToken });
  assert.ok(customers.data.customers.length >= 1);
});

test('payments: config, online intent is 501 not_configured, offline works, webhook/refund stubbed', async () => {
  const cfg = await req('GET', '/api/payments/config');
  assert.equal(cfg.data.payment.onlineEnabled, false);
  assert.deepEqual(cfg.data.payment.offlineMethods, ['pay_at_store', 'cash_on_delivery']);
  const intent = await req('POST', '/api/payments/intent', { token: customerToken, body: { method: 'online', amount: 500, storeId: restaurant.id } });
  assert.equal(intent.status, 501);
  assert.equal(intent.data.error.code, 'not_configured');
  // Standalone offline records are a store-team tool (customers record
  // offline payment through checkout); admin recording still works.
  const offline = await req('POST', '/api/payments/intent', { token: adminToken, body: { method: 'cash_on_delivery', amount: 500, storeId: restaurant.id } });
  assert.equal(offline.status, 201);
  assert.equal(offline.data.payment.status, 'pending_offline');
  const webhook = await req('POST', '/api/payments/webhook', { body: { event: 'payment.captured' } });
  assert.equal(webhook.status, 501);
  const refund = await req('POST', `/api/payments/${offline.data.payment.id}/refund`, { token: adminToken, body: { amount: 100 } });
  assert.equal(refund.status, 501);
  const refundUnknown = await req('POST', '/api/payments/pay_x/refund', { token: adminToken, body: { amount: 100 } });
  assert.equal(refundUnknown.status, 404);
});

test('frontend is served', async () => {
  const res = await fetch(`${BASE}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /StoreOS/);
  const js = await fetch(`${BASE}/app.js`);
  assert.equal(js.status, 200);
});
