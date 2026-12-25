'use strict';
/** Security hardening integration tests: authorization/IDOR, public
 *  payload hygiene, auth rate limiting, headers, body limits, webhook
 *  fail-closed + signature verification, price tampering, state
 *  transitions, mass assignment, and production demo gating. */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const PORT = 3201;
const BASE = `http://127.0.0.1:${PORT}`;
const WEBHOOK_SECRET = 'whsec_test_secret_123';
const API_KEY = 'rzp_test_key_SHOULD_NOT_LEAK';
let server, dataFile;
let platform, owner, staff, customer, customer2, rival;
let salon, restaurant, rivalStore, rivalItem;
let salonItem, salonCategory, salonStaff, salonCoupon, customerOrder, customerBooking, salonPayment;

async function req(method, p, { token, body, raw, headers = {} } = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw !== undefined ? raw : body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* html etc. */ }
  return { status: res.status, data, text, headers: res.headers };
}
async function login(email, password) {
  const r = await req('POST', '/api/auth/login', { body: { email, password } });
  assert.equal(r.status, 200, `login ${email}`);
  return r.data;
}
async function spawnServer(port, env) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'storeos-sec-')), 'db.json');
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), DATA_FILE: file, ...env },
    stdio: 'pipe',
  });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) break; } catch { /* not up */ }
    await new Promise(r => setTimeout(r, 100));
  }
  return { child, file, base: `http://127.0.0.1:${port}` };
}

before(async () => {
  const started = await spawnServer(PORT, {
    NODE_ENV: 'development', SEED_DEMO: 'true',
    PAYMENT_PROVIDER: 'razorpay', PAYMENT_API_KEY: API_KEY,
    PAYMENT_API_SECRET: 'api_secret_SHOULD_NOT_LEAK', PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
  });
  server = started.child; dataFile = started.file;

  platform = (await login('admin@demo.local', 'Admin123!')).token;
  owner = (await login('owner@demo.local', 'Owner123!')).token;
  staff = (await login('staff@demo.local', 'Staff123!')).token;
  const cust = await login('customer@demo.local', 'Customer123!');
  customer = cust.token;
  customer2 = (await login('meera@demo.local', 'Customer123!')).token;

  const stores = (await req('GET', '/api/stores')).data.stores;
  salon = stores.find(s => s.type === 'salon');
  restaurant = stores.find(s => s.type === 'restaurant');

  // A rival tenant: its own store_admin, store, catalog, staff, coupon.
  const reg = await req('POST', '/api/auth/register', { body: { name: 'Rival Owner', email: 'rival@example.com', password: 'RivalPass123', role: 'store_admin' } });
  assert.equal(reg.status, 201);
  rival = reg.data.token;
  rivalStore = (await req('POST', '/api/stores', { token: rival, body: { name: 'Rival Retail', type: 'retail' } })).data.store;
  rivalItem = (await req('GET', `/api/stores/${rivalStore.id}/catalog`)).data.items[0];
  await req('POST', `/api/stores/${rivalStore.id}/coupons`, { token: rival, body: { code: 'RIVAL20', type: 'percent', value: 20 } });

  const catalog = (await req('GET', `/api/stores/${salon.id}/catalog?all=1`, { token: owner })).data;
  salonItem = catalog.items[0]; salonCategory = catalog.categories[0];
  salonStaff = (await req('GET', `/api/stores/${salon.id}/staff`, { token: owner })).data.staff[0];
  salonCoupon = (await req('GET', `/api/stores/${salon.id}/coupons`, { token: owner })).data.coupons[0];

  const dish = (await req('GET', `/api/stores/${restaurant.id}/catalog`)).data.items.find(i => i.stock > 5);
  customerOrder = (await req('POST', '/api/orders', {
    token: customer,
    body: { storeId: restaurant.id, items: [{ itemId: dish.id, qty: 1 }], fulfilment: 'pickup', customerName: 'Rahul Customer' },
  })).data.order;
  const date = new Date(Date.now() + 9 * 864e5).toISOString().slice(0, 10);
  customerBooking = (await req('POST', '/api/bookings', {
    token: customer,
    body: { storeId: salon.id, staffId: salonStaff.id, date, time: '10:00', customerName: 'Rahul Customer' },
  })).data.booking;
  salonPayment = (await req('GET', `/api/payments?storeId=${restaurant.id}`, { token: owner })).data.payments[0];
  assert.ok(customerOrder && customerBooking && salonPayment);
});
after(() => { server.kill(); fs.rmSync(path.dirname(dataFile), { recursive: true, force: true }); });

test('unauthenticated access is blocked on private endpoints', async () => {
  const attempts = [
    ['GET', '/api/auth/me'], ['GET', '/api/stores?mine=1'], ['GET', '/api/orders?mine=1'],
    ['GET', '/api/bookings?mine=1'], ['GET', `/api/admin/overview?storeId=${salon.id}`],
    ['GET', `/api/admin/customers?storeId=${salon.id}`], ['GET', `/api/payments?storeId=${salon.id}`],
    ['GET', `/api/stores/${salon.id}/coupons`], ['POST', '/api/stores'],
    ['POST', `/api/stores/${salon.id}/items`], ['PATCH', `/api/stores/${salon.id}`],
    ['PATCH', `/api/orders/${customerOrder.id}/status`], ['POST', `/api/orders/${customerOrder.id}/cancel`],
    ['GET', `/api/orders/${customerOrder.id}`], ['PATCH', '/api/profile'],
    ['POST', '/api/payments/intent'], ['POST', `/api/payments/${salonPayment.id}/refund`],
  ];
  for (const [method, p] of attempts) {
    const r = await req(method, p, { body: method === 'GET' ? undefined : {} });
    assert.equal(r.status, 401, `${method} ${p} should be 401, got ${r.status}`);
  }
});

test('customers are blocked from every admin endpoint', async () => {
  const attempts = [
    ['POST', '/api/stores', { name: 'Nope', type: 'salon' }],
    ['PATCH', `/api/stores/${salon.id}`, { name: 'Hacked' }],
    ['DELETE', `/api/stores/${salon.id}`],
    ['POST', `/api/stores/${salon.id}/categories`, { name: 'X' }],
    ['PATCH', `/api/categories/${salonCategory.id}`, { name: 'X' }],
    ['DELETE', `/api/categories/${salonCategory.id}`],
    ['POST', `/api/stores/${salon.id}/items`, { name: 'X', price: 1 }],
    ['PATCH', `/api/items/${salonItem.id}`, { price: 1 }],
    ['DELETE', `/api/items/${salonItem.id}`],
    ['POST', `/api/items/${salonItem.id}/adjust-stock`, { set: 999 }],
    ['POST', `/api/stores/${salon.id}/staff`, { name: 'X' }],
    ['PATCH', `/api/staff/${salonStaff.id}`, { name: 'X' }],
    ['DELETE', `/api/staff/${salonStaff.id}`],
    ['GET', `/api/stores/${salon.id}/coupons`],
    ['POST', `/api/stores/${salon.id}/coupons`, { code: 'HACK', type: 'percent', value: 99 }],
    ['PATCH', `/api/coupons/${salonCoupon.id}`, { value: 99 }],
    ['DELETE', `/api/coupons/${salonCoupon.id}`],
    ['GET', `/api/orders?storeId=${salon.id}`],
    ['PATCH', `/api/orders/${customerOrder.id}/status`, { status: 'completed' }],
    ['GET', `/api/bookings?storeId=${salon.id}`],
    ['PATCH', `/api/bookings/${customerBooking.id}/status`, { status: 'completed' }],
    ['GET', `/api/admin/overview?storeId=${salon.id}`],
    ['GET', `/api/admin/customers?storeId=${salon.id}`],
    ['GET', `/api/payments?storeId=${salon.id}`],
    ['POST', `/api/payments/${salonPayment.id}/refund`, { amount: 1 }],
  ];
  for (const [method, p, body] of attempts) {
    const r = await req(method, p, { token: customer2, body });
    assert.equal(r.status, 403, `${method} ${p} should be 403 for customer, got ${r.status}`);
  }
  // Another customer's order/booking cannot be viewed or cancelled.
  assert.equal((await req('GET', `/api/orders/${customerOrder.id}`, { token: customer2 })).status, 403);
  assert.equal((await req('POST', `/api/orders/${customerOrder.id}/cancel`, { token: customer2 })).status, 403);
  assert.equal((await req('POST', `/api/bookings/${customerBooking.id}/cancel`, { token: customer2 })).status, 403);
});

test('cross-store IDOR: a rival store admin cannot touch another tenant', async () => {
  const attempts = [
    ['PATCH', `/api/stores/${salon.id}`, { name: 'Hacked' }],
    ['POST', `/api/stores/${salon.id}/categories`, { name: 'X' }],
    ['PATCH', `/api/categories/${salonCategory.id}`, { name: 'X' }],
    ['DELETE', `/api/categories/${salonCategory.id}`],
    ['POST', `/api/stores/${salon.id}/items`, { name: 'X', price: 1 }],
    ['PATCH', `/api/items/${salonItem.id}`, { price: 1 }],
    ['DELETE', `/api/items/${salonItem.id}`],
    ['POST', `/api/items/${salonItem.id}/adjust-stock`, { set: 0 }],
    ['POST', `/api/stores/${salon.id}/staff`, { name: 'X' }],
    ['PATCH', `/api/staff/${salonStaff.id}`, { phone: '0' }],
    ['DELETE', `/api/staff/${salonStaff.id}`],
    ['GET', `/api/stores/${salon.id}/coupons`],
    ['POST', `/api/stores/${salon.id}/coupons`, { code: 'HACK', type: 'percent', value: 99 }],
    ['PATCH', `/api/coupons/${salonCoupon.id}`, { value: 99 }],
    ['DELETE', `/api/coupons/${salonCoupon.id}`],
    ['GET', `/api/orders?storeId=${restaurant.id}`],
    ['GET', `/api/orders/${customerOrder.id}`],
    ['PATCH', `/api/orders/${customerOrder.id}/status`, { status: 'cancelled' }],
    ['POST', `/api/orders/${customerOrder.id}/cancel`],
    ['GET', `/api/bookings?storeId=${salon.id}`],
    ['PATCH', `/api/bookings/${customerBooking.id}/status`, { status: 'cancelled' }],
    ['POST', `/api/bookings/${customerBooking.id}/cancel`],
    ['GET', `/api/admin/overview?storeId=${salon.id}`],
    ['GET', `/api/admin/customers?storeId=${salon.id}`],
    ['GET', `/api/payments?storeId=${restaurant.id}`],
    ['POST', `/api/payments/${salonPayment.id}/refund`, { amount: 1 }],
    ['POST', '/api/payments/intent', { method: 'pay_at_store', storeId: restaurant.id, orderId: customerOrder.id, amount: customerOrder.total }],
  ];
  for (const [method, p, body] of attempts) {
    const r = await req(method, p, { token: rival, body });
    assert.equal(r.status, 403, `${method} ${p} should be 403 for rival tenant, got ${r.status}`);
  }
  // CRM edit needs a customer relationship with a store the caller manages.
  const customers = (await req('GET', `/api/admin/customers?storeId=${restaurant.id}`, { token: owner })).data.customers;
  assert.ok(customers.length >= 1);
  const crm = await req('PATCH', `/api/admin/customers/${customers[0].id}`, { token: rival, body: { loyaltyPoints: 999999, notes: 'hacked' } });
  assert.equal(crm.status, 403);
  // And the legitimate owner can still do it.
  const okCrm = await req('PATCH', `/api/admin/customers/${customers[0].id}`, { token: owner, body: { notes: 'VIP' } });
  assert.equal(okCrm.status, 200);
  // Rival's own store still works for the rival.
  assert.equal((await req('GET', `/api/admin/overview?storeId=${rivalStore.id}`, { token: rival })).status, 200);
});

test('staff operate but cannot manage settings/catalog/payments/CRM', async () => {
  // Staff member of the salon: operations allowed.
  assert.equal((await req('GET', `/api/admin/overview?storeId=${salon.id}`, { token: staff })).status, 200);
  assert.equal((await req('GET', `/api/bookings?storeId=${salon.id}`, { token: staff })).status, 200);
  const stocked = (await req('POST', `/api/stores/${salon.id}/items`, { token: owner, body: { name: 'Hair Serum', price: 399, stock: 5 } })).data.item;
  const adj = await req('POST', `/api/items/${stocked.id}/adjust-stock`, { token: staff, body: { delta: 2 } });
  assert.equal(adj.status, 200); assert.equal(adj.data.item.stock, 7);
  // Management is not.
  const attempts = [
    ['PATCH', `/api/stores/${salon.id}`, { name: 'Hacked' }],
    ['POST', `/api/stores/${salon.id}/items`, { name: 'X', price: 1 }],
    ['PATCH', `/api/items/${salonItem.id}`, { price: 1 }],
    ['DELETE', `/api/items/${salonItem.id}`],
    ['POST', `/api/stores/${salon.id}/categories`, { name: 'X' }],
    ['POST', `/api/stores/${salon.id}/staff`, { name: 'X' }],
    ['DELETE', `/api/staff/${salonStaff.id}`],
    ['GET', `/api/stores/${salon.id}/coupons`],
    ['POST', `/api/stores/${salon.id}/coupons`, { code: 'HACK', type: 'percent', value: 99 }],
    ['GET', `/api/payments?storeId=${salon.id}`],
    ['POST', `/api/payments/${salonPayment.id}/refund`, { amount: 1 }],
  ];
  for (const [method, p, body] of attempts) {
    const r = await req(method, p, { token: staff, body });
    assert.equal(r.status, 403, `${method} ${p} should be 403 for staff, got ${r.status}`);
  }
  const customers = (await req('GET', `/api/admin/customers?storeId=${salon.id}`, { token: owner })).data.customers;
  if (customers.length) {
    const crm = await req('PATCH', `/api/admin/customers/${customers[0].id}`, { token: staff, body: { loyaltyPoints: 9999 } });
    assert.equal(crm.status, 403);
  }
  // Staff of one store has no access to another store at all.
  assert.equal((await req('GET', `/api/admin/overview?storeId=${restaurant.id}`, { token: staff })).status, 403);
});

test('public storefront payloads contain no PII, payment config, or secrets', async () => {
  const urls = ['/api/stores', `/api/stores/${salon.id}`, `/api/stores/${salon.id}/catalog`,
    `/api/stores/${salon.id}/staff`, '/api/templates', '/api/payments/config', '/api/health'];
  for (const u of urls) {
    const r = await req('GET', u);
    assert.equal(r.status, 200, u);
    for (const leak of ['ownerId', 'passwordHash', 'tokenHash', API_KEY, 'api_secret_SHOULD_NOT_LEAK',
      WEBHOOK_SECRET, 'admin@demo.local', 'owner@demo.local', 'staff@demo.local', '+91 90000', '"sku"', 'Prefers evening']) {
      assert.ok(!r.text.includes(leak), `${u} leaked ${leak}`);
    }
  }
  const pub = (await req('GET', `/api/stores/${salon.id}`)).data.store;
  assert.equal(pub.payment, undefined);
  assert.equal(pub.contact.email, undefined);
  assert.ok(pub.branding.primary && pub.terminology.catalog, 'public branding/terminology still present');
  const pubStaff = (await req('GET', `/api/stores/${salon.id}/staff`)).data.staff;
  assert.ok(pubStaff.length >= 1 && pubStaff[0].name && pubStaff[0].email === undefined && pubStaff[0].phone === undefined);
  // A customer's own profile must not contain internal CRM notes/memberships.
  const me = (await req('GET', '/api/auth/me', { token: customer })).data.user;
  assert.equal(me.notes, undefined); assert.equal(me.storeIds, undefined); assert.equal(me.passwordHash, undefined);
});

test('mass assignment cannot inject payment secrets or break types', async () => {
  const patched = await req('PATCH', `/api/stores/${salon.id}`, {
    token: owner,
    body: {
      payment: { provider: 'stripe', apiKey: 'LEAK_ME', webhookSecret: 'LEAK_ME_TOO' },
      branding: { primary: 'red; background:url(evil)', accent: '#00ff00' },
      name: { evil: true }, ownerId: 'user_customer', settings: { deliveryFee: -500, hacked: 1 },
    },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.store.payment.provider, 'stripe');
  assert.deepEqual(Object.keys(patched.data.store.payment).sort(), ['offlineMethods', 'provider']);
  assert.notEqual(patched.data.store.branding.primary, 'red; background:url(evil)');
  assert.equal(patched.data.store.branding.accent, '#00ff00');
  assert.equal(typeof patched.data.store.name, 'string');
  assert.equal(patched.data.store.settings.deliveryFee, 0, 'negative delivery fee clamped');
  assert.equal(patched.data.store.settings.hacked, undefined);
  const pub = await req('GET', `/api/stores/${salon.id}`);
  assert.ok(!pub.text.includes('LEAK_ME'));
  // Restore a sane provider for later tests.
  await req('PATCH', `/api/stores/${salon.id}`, { token: owner, body: { payment: { provider: null } } });
  // Item cannot point at another store's category.
  const rivalCat = (await req('GET', `/api/stores/${rivalStore.id}/catalog`)).data.categories[0];
  const badItem = await req('POST', `/api/stores/${salon.id}/items`, { token: owner, body: { name: 'X', price: 10, categoryId: rivalCat.id } });
  assert.equal(badItem.status, 400);
});

test('login: no enumeration, password policy, rate-limit lockout, logout invalidates', async () => {
  const unknown = await req('POST', '/api/auth/login', { body: { email: 'nobody@example.com', password: 'Whatever123' } });
  const wrong = await req('POST', '/api/auth/login', { body: { email: 'customer@demo.local', password: 'WrongPass123' } });
  assert.equal(unknown.status, 401); assert.equal(wrong.status, 401);
  assert.deepEqual(unknown.data, wrong.data, 'identical error for unknown email vs wrong password');

  const weak = await req('POST', '/api/auth/register', { body: { name: 'Weak', email: 'weak@example.com', password: 'short1' } });
  assert.equal(weak.status, 400);
  const noDigit = await req('POST', '/api/auth/register', { body: { name: 'Weak', email: 'weak2@example.com', password: 'onlyletters' } });
  assert.equal(noDigit.status, 400);

  const reg = await req('POST', '/api/auth/register', { body: { name: 'Victim', email: 'victim@example.com', password: 'VictimPass123' } });
  assert.equal(reg.status, 201);
  for (let i = 0; i < 10; i++) {
    const r = await req('POST', '/api/auth/login', { body: { email: 'victim@example.com', password: 'WrongPass123' } });
    assert.equal(r.status, 401, `failure ${i + 1}`);
  }
  const locked = await req('POST', '/api/auth/login', { body: { email: 'victim@example.com', password: 'VictimPass123' } });
  assert.equal(locked.status, 429, 'correct password is refused during lockout');
  assert.ok(locked.headers.get('retry-after'));
  // Other accounts are unaffected.
  assert.equal((await req('POST', '/api/auth/login', { body: { email: 'meera@demo.local', password: 'Customer123!' } })).status, 200);

  const session = await login('customer@demo.local', 'Customer123!');
  assert.equal((await req('GET', '/api/auth/me', { token: session.token })).status, 200);
  await req('POST', '/api/auth/logout', { token: session.token });
  assert.equal((await req('GET', '/api/auth/me', { token: session.token })).status, 401, 'logout invalidates the token');
  // Raw session tokens are never persisted.
  const dbText = fs.readFileSync(dataFile, 'utf8');
  assert.ok(!dbText.includes(session.token), 'raw token must not be in the DB file');
  assert.ok(dbText.includes('tokenHash'));
});

test('security headers, CORS same-origin default, no stack leaks', async () => {
  for (const p of ['/', '/api/health']) {
    const r = await req('GET', p, { headers: { Origin: 'https://evil.example' } });
    assert.match(r.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.match(r.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.ok(r.headers.get('referrer-policy'));
    assert.equal(r.headers.get('access-control-allow-origin'), null, 'no CORS for unlisted origins');
  }
  const preflight = await req('OPTIONS', '/api/orders', { headers: { Origin: 'https://evil.example' } });
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  const notFound = await req('GET', '/api/nope');
  assert.equal(notFound.status, 404);
  assert.ok(!/at .*\(.*:\d+:\d+\)/.test(notFound.text), 'no stack trace in errors');
});

test('body limits: oversized, invalid JSON, and non-object bodies rejected', async () => {
  const big = await req('POST', '/api/auth/login', { raw: JSON.stringify({ email: 'a@b.co', password: 'x'.repeat(300 * 1024) }) });
  assert.equal(big.status, 413);
  const invalid = await req('POST', '/api/auth/login', { raw: '{not json' });
  assert.equal(invalid.status, 400);
  const array = await req('POST', '/api/auth/login', { raw: '[1,2,3]' });
  assert.equal(array.status, 400);
  const nul = await req('POST', '/api/auth/login', { raw: 'null' });
  assert.equal(nul.status, 400);
});

test('static serving cannot escape public/', async () => {
  const rawGet = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
      let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, text }));
    }).on('error', reject);
  });
  for (const p of ['/%2e%2e/server/index.js', '/..%2fserver%2findex.js', '/%2e%2e/data/db.json', '/server/index.js']) {
    const r = await rawGet(p);
    assert.ok(!r.text.includes('scrypt') && !r.text.includes('passwordHash'), `${p} must not serve source/data`);
  }
});

test('webhook fails closed and verifies HMAC signatures timing-safely', async () => {
  const payload = JSON.stringify({ event: 'payment.captured', id: 'pay_123' });
  const noSig = await req('POST', '/api/payments/webhook', { raw: payload });
  assert.equal(noSig.status, 401);
  const badSig = await req('POST', '/api/payments/webhook', { raw: payload, headers: { 'x-payment-signature': 'deadbeef'.repeat(8) } });
  assert.equal(badSig.status, 401);
  const goodSig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex');
  const good = await req('POST', '/api/payments/webhook', { raw: payload, headers: { 'x-razorpay-signature': goodSig } });
  assert.equal(good.status, 501, 'valid signature reaches the (unimplemented) adapter, never marks paid');
  assert.equal(good.data.error.code, 'not_configured');
  // Tampered body with the old signature fails.
  const tampered = await req('POST', '/api/payments/webhook', { raw: payload.replace('123', '999'), headers: { 'x-razorpay-signature': goodSig } });
  assert.equal(tampered.status, 401);
  // Stripe-style with fresh timestamp passes; stale timestamp is replay-rejected.
  const ts = Math.floor(Date.now() / 1000);
  const stripeSig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${payload}`).digest('hex');
  const stripe = await req('POST', '/api/payments/webhook', { raw: payload, headers: { 'stripe-signature': `t=${ts},v1=${stripeSig}` } });
  assert.equal(stripe.status, 501);
  const oldTs = ts - 3600;
  const oldSig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${oldTs}.${payload}`).digest('hex');
  const replay = await req('POST', '/api/payments/webhook', { raw: payload, headers: { 'stripe-signature': `t=${oldTs},v1=${oldSig}` } });
  assert.equal(replay.status, 401);
});

test('order price tampering is ignored; addons/stock/quantity enforced', async () => {
  const catalog = (await req('GET', `/api/stores/${restaurant.id}/catalog`)).data;
  const dish = catalog.items.find(i => (i.addons || []).some(a => a.name === 'Extra cheese') && i.stock > 3);
  assert.ok(dish);
  const placed = await req('POST', '/api/orders', {
    token: customer2,
    body: {
      storeId: restaurant.id, fulfilment: 'pickup', total: 1, subtotal: 1,
      items: [{ itemId: dish.id, qty: 1, price: 1, addons: [{ name: 'Extra cheese', price: 0 }] }],
    },
  });
  assert.equal(placed.status, 201);
  assert.equal(placed.data.order.subtotal, dish.price + 49, 'catalog item + addon prices win');
  assert.ok(placed.data.order.total > dish.price);

  const unknownAddon = await req('POST', '/api/orders', {
    token: customer2,
    body: { storeId: restaurant.id, items: [{ itemId: dish.id, qty: 1, addons: [{ name: 'Free gold', price: 0 }] }] },
  });
  assert.equal(unknownAddon.status, 400);
  const dupLines = await req('POST', '/api/orders', {
    token: customer2,
    body: { storeId: restaurant.id, items: [{ itemId: dish.id, qty: dish.stock }, { itemId: dish.id, qty: dish.stock }] },
  });
  assert.equal(dupLines.status, 409, 'duplicate lines aggregate against stock');
  for (const qty of [0, -1, 101, 100000]) {
    const r = await req('POST', '/api/orders', { token: customer2, body: { storeId: restaurant.id, items: [{ itemId: dish.id, qty }] } });
    assert.equal(r.status, 400, `qty ${qty}`);
  }
  // Item from another store cannot be ordered here.
  const cross = await req('POST', '/api/orders', { token: customer2, body: { storeId: restaurant.id, items: [{ itemId: rivalItem.id, qty: 1 }] } });
  assert.equal(cross.status, 400);
});

test('coupon abuse: percent cap, store scope, per-customer reuse', async () => {
  const over = await req('POST', `/api/stores/${restaurant.id}/coupons`, { token: owner, body: { code: 'TOOMUCH', type: 'percent', value: 150 } });
  assert.equal(over.status, 400);
  const crossScope = await req('POST', '/api/coupons/validate', { body: { storeId: restaurant.id, code: 'RIVAL20', subtotal: 1000 } });
  assert.equal(crossScope.status, 404, 'coupon from another store does not validate here');

  const dish = (await req('GET', `/api/stores/${restaurant.id}/catalog`)).data.items.find(i => i.price >= 250 && i.stock > 2);
  const first = await req('POST', '/api/orders', {
    token: customer2,
    body: { storeId: restaurant.id, items: [{ itemId: dish.id, qty: 1 }], fulfilment: 'pickup', couponCode: 'WELCOME10' },
  });
  assert.equal(first.status, 201);
  assert.ok(first.data.order.discount > 0);
  const reuse = await req('POST', '/api/orders', {
    token: customer2,
    body: { storeId: restaurant.id, items: [{ itemId: dish.id, qty: 1 }], fulfilment: 'pickup', couponCode: 'WELCOME10' },
  });
  assert.equal(reuse.status, 400, 'WELCOME10 is once per customer');
  // Expired coupon is rejected.
  await req('POST', `/api/stores/${restaurant.id}/coupons`, { token: owner, body: { code: 'OLDCODE', type: 'percent', value: 10, expiresAt: '2020-01-01' } });
  const expired = await req('POST', '/api/coupons/validate', { body: { storeId: restaurant.id, code: 'OLDCODE', subtotal: 1000 } });
  assert.equal(expired.status, 400);
});

test('state transitions cannot skip, resurrect, or double-restore', async () => {
  const dish = (await req('GET', `/api/stores/${restaurant.id}/catalog`)).data.items.find(i => i.stock > 2);
  const order = (await req('POST', '/api/orders', { token: customer, body: { storeId: restaurant.id, items: [{ itemId: dish.id, qty: 1 }], fulfilment: 'pickup' } })).data.order;
  const skip = await req('PATCH', `/api/orders/${order.id}/status`, { token: owner, body: { status: 'completed' } });
  assert.equal(skip.status, 409, 'pending -> completed skips steps');
  for (const status of ['confirmed', 'preparing']) {
    assert.equal((await req('PATCH', `/api/orders/${order.id}/status`, { token: owner, body: { status } })).status, 200);
  }
  const customerCancel = await req('POST', `/api/orders/${order.id}/cancel`, { token: customer });
  assert.equal(customerCancel.status, 409, 'customer cannot cancel once preparing');
  assert.equal((await req('PATCH', `/api/orders/${order.id}/status`, { token: owner, body: { status: 'ready' } })).status, 200);
  assert.equal((await req('PATCH', `/api/orders/${order.id}/status`, { token: owner, body: { status: 'completed' } })).status, 200);
  const resurrect = await req('PATCH', `/api/orders/${order.id}/status`, { token: owner, body: { status: 'pending' } });
  assert.equal(resurrect.status, 409, 'completed is terminal');

  const booking = customerBooking;
  const bSkip = await req('PATCH', `/api/bookings/${booking.id}/status`, { token: owner, body: { status: 'completed' } });
  assert.equal(bSkip.status, 409, 'pending booking cannot complete directly');
  assert.equal((await req('PATCH', `/api/bookings/${booking.id}/status`, { token: owner, body: { status: 'confirmed' } })).status, 200);
  assert.equal((await req('PATCH', `/api/bookings/${booking.id}/status`, { token: owner, body: { status: 'completed' } })).status, 200);
  assert.equal((await req('POST', `/api/bookings/${booking.id}/cancel`, { token: customer })).status, 409);
});

test('booking validation: real dates, guests, cross-store item/staff, overlap', async () => {
  const date = new Date(Date.now() + 10 * 864e5).toISOString().slice(0, 10);
  for (const body of [
    { storeId: salon.id, date: '2026-99-99', time: '10:00' },
    { storeId: salon.id, date, time: '99:99' },
    { storeId: salon.id, date, time: '10:00', guests: 5000 },
    { storeId: salon.id, date, time: '10:00', itemId: rivalItem.id },
    { storeId: salon.id, date, time: '10:00', staffId: 'staff_nope' },
  ]) {
    const r = await req('POST', '/api/bookings', { token: customer, body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  // Overlap: 45-min service at 12:00 blocks a 12:30 start with same staff.
  const haircut = (await req('GET', `/api/stores/${salon.id}/catalog`)).data.items.find(i => i.durationMins === 45);
  const first = await req('POST', '/api/bookings', { token: customer, body: { storeId: salon.id, itemId: haircut.id, staffId: salonStaff.id, date, time: '12:00' } });
  assert.equal(first.status, 201);
  const overlap = await req('POST', '/api/bookings', { token: customer2, body: { storeId: salon.id, itemId: haircut.id, staffId: salonStaff.id, date, time: '12:30' } });
  assert.equal(overlap.status, 409);
});

test('payment intent/refund authorization and amount integrity', async () => {
  const mismatch = await req('POST', '/api/payments/intent', {
    token: customer, body: { method: 'pay_at_store', storeId: restaurant.id, orderId: customerOrder.id, amount: 1 },
  });
  assert.equal(mismatch.status, 400, 'amount must match the order total');
  const standalone = await req('POST', '/api/payments/intent', {
    token: customer, body: { method: 'cash_on_delivery', storeId: restaurant.id, amount: 500 },
  });
  assert.equal(standalone.status, 403, 'customers cannot mint standalone payment records');
  const tooMuch = await req('POST', `/api/payments/${salonPayment.id}/refund`, { token: owner, body: { amount: salonPayment.amount + 1 } });
  assert.equal(tooMuch.status, 400);
  const cfg = await req('GET', '/api/payments/config');
  assert.ok(!cfg.text.includes(API_KEY) && !cfg.text.includes(WEBHOOK_SECRET));
});

test('production: demo accounts are not seeded; bootstrap admin works', async () => {
  const prod = await spawnServer(3202, { NODE_ENV: 'production', SEED_DEMO: '', PAYMENT_WEBHOOK_SECRET: '' });
  try {
    const health = await (await fetch(`${prod.base}/api/health`)).json();
    assert.equal(health.demoMode, false);
    assert.equal(health.stores, 0);
    const demoLogin = await fetch(`${prod.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@demo.local', password: 'Admin123!' }),
    });
    assert.equal(demoLogin.status, 401, 'known demo password must not work in production');
    const reg = await fetch(`${prod.base}/api/auth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Real Owner', email: 'owner@real.example', password: 'RealOwner123', role: 'store_admin' }),
    });
    assert.equal(reg.status, 201, 'first real owner can still self-register');
  } finally { prod.child.kill(); fs.rmSync(path.dirname(prod.file), { recursive: true, force: true }); }

  const boot = await spawnServer(3203, {
    NODE_ENV: 'production', SEED_DEMO: 'false',
    BOOTSTRAP_ADMIN_EMAIL: 'root@real.example', BOOTSTRAP_ADMIN_PASSWORD: 'Bootstrap123!',
  });
  try {
    const res = await fetch(`${boot.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'root@real.example', password: 'Bootstrap123!' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).user.role, 'platform_admin');
  } finally { boot.child.kill(); fs.rmSync(path.dirname(boot.file), { recursive: true, force: true }); }
});
