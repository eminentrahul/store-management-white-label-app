'use strict';
const { hashPassword, newId } = require('./auth');
const { TEMPLATES } = require('./templates');

const daysAgo = (n, h = 12) => { const d = new Date(); d.setDate(d.getDate() - n); d.setHours(h, 15, 0, 0); return d.toISOString(); };
const inDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

function makeStore(type, name, ownerId, extra = {}) {
  const t = TEMPLATES[type];
  return {
    id: newId('store'), slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name, type, tagline: t.tagline, ownerId, active: true,
    branding: { ...t.branding, logoInitials: name.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase() },
    terminology: { ...t.terminology }, modules: { ...t.modules }, fulfilment: [...t.fulfilment],
    currency: 'INR', taxRate: 5,
    contact: { email: `hello@${name.toLowerCase().replace(/[^a-z0-9]+/g, '')}.example`, phone: '+91 98765 43210', address: '12, MG Road', city: 'Bengaluru' },
    hours: { mon: '09:00-21:00', tue: '09:00-21:00', wed: '09:00-21:00', thu: '09:00-21:00', fri: '09:00-22:00', sat: '09:00-22:00', sun: '10:00-20:00' },
    settings: { deliveryFee: 40, freeDeliveryAbove: 499, minOrder: 99, bookingSlotMins: 30, tables: type === 'restaurant' ? 12 : 0 },
    payment: { provider: null, offlineMethods: ['pay_at_store', 'cash_on_delivery'] },
    createdAt: daysAgo(60), ...extra,
  };
}

function seed() {
  const users = [
    { id: 'user_platform', name: 'Platform Admin', email: 'admin@demo.local', passwordHash: hashPassword('Admin123!'), role: 'platform_admin', storeIds: [], phone: '', loyaltyPoints: 0, notes: '', createdAt: daysAgo(90) },
    { id: 'user_owner', name: 'Priya Owner', email: 'owner@demo.local', passwordHash: hashPassword('Owner123!'), role: 'store_admin', storeIds: [], phone: '+91 90000 11111', loyaltyPoints: 0, notes: '', createdAt: daysAgo(80) },
    { id: 'user_staff', name: 'Arjun Staff', email: 'staff@demo.local', passwordHash: hashPassword('Staff123!'), role: 'staff', storeIds: [], phone: '+91 90000 22222', loyaltyPoints: 0, notes: '', createdAt: daysAgo(70) },
    { id: 'user_customer', name: 'Rahul Customer', email: 'customer@demo.local', passwordHash: hashPassword('Customer123!'), role: 'customer', storeIds: [], phone: '+91 90000 33333', loyaltyPoints: 240, notes: 'Prefers evening slots.', createdAt: daysAgo(50) },
    { id: 'user_customer2', name: 'Meera Nair', email: 'meera@demo.local', passwordHash: hashPassword('Customer123!'), role: 'customer', storeIds: [], phone: '+91 90000 44444', loyaltyPoints: 90, notes: '', createdAt: daysAgo(40) },
  ];
  const salon = makeStore('salon', 'Glow Studio Salon', 'user_owner');
  const restaurant = makeStore('restaurant', 'Spice Route Kitchen', 'user_owner', { taxRate: 5 });
  const retail = makeStore('retail', 'FreshKart Daily', 'user_owner', { taxRate: 0 });
  const stores = [salon, restaurant, retail];
  users[1].storeIds = stores.map(s => s.id);
  users[2].storeIds = [salon.id];

  const categories = [], items = [], staff = [], coupons = [];
  for (const store of stores) {
    const t = TEMPLATES[store.type];
    const catByName = {};
    t.categories.forEach((name, i) => {
      const c = { id: newId('cat'), storeId: store.id, name, sortOrder: i, active: true };
      categories.push(c); catByName[name] = c.id;
    });
    for (const [cat, name, description, price, durationMins, stock] of t.sampleItems) {
      items.push({
        id: newId('item'), storeId: store.id, categoryId: catByName[cat], name, description,
        price, durationMins, stock, sku: name.slice(0, 3).toUpperCase() + '-' + Math.floor(100 + Math.random() * 900),
        icon: t.icon, variants: [], addons: store.type === 'restaurant' ? [{ name: 'Extra cheese', price: 49 }] : [],
        active: true, createdAt: daysAgo(30),
      });
    }
    coupons.push(
      { id: newId('cpn'), storeId: store.id, code: 'WELCOME10', type: 'percent', value: 10, minOrder: 199, active: true, expiresAt: inDays(90), usageLimit: 500, usedCount: 3, perCustomerLimit: 1, redeemedBy: [] },
      { id: newId('cpn'), storeId: store.id, code: 'FLAT100', type: 'flat', value: 100, minOrder: 999, active: true, expiresAt: inDays(90), usageLimit: 200, usedCount: 1, perCustomerLimit: null, redeemedBy: [] },
    );
  }
  staff.push(
    { id: newId('staff'), storeId: salon.id, name: 'Arjun Staff', title: 'Senior Stylist', email: 'staff@demo.local', phone: '+91 90000 22222', specialties: ['Hair', 'Colour'], active: true },
    { id: newId('staff'), storeId: salon.id, name: 'Sara Thomas', title: 'Skin Specialist', email: 'sara@demo.local', phone: '+91 90000 55555', specialties: ['Facial', 'Nails'], active: true },
    { id: newId('staff'), storeId: restaurant.id, name: 'Chef Vikram', title: 'Head Chef', email: 'vikram@demo.local', phone: '+91 90000 66666', specialties: ['North Indian'], active: true },
    { id: newId('staff'), storeId: retail.id, name: 'Divya Rao', title: 'Store Manager', email: 'divya@demo.local', phone: '+91 90000 77777', specialties: ['Operations'], active: true },
  );

  const itemOf = (storeId, idx) => items.filter(i => i.storeId === storeId)[idx];
  const mkOrder = (n, store, customer, lines, status, ago, fulfilment = 'pickup') => {
    const snap = lines.map(([item, qty]) => ({ itemId: item.id, name: item.name, price: item.price, qty }));
    const subtotal = snap.reduce((s, l) => s + l.price * l.qty, 0);
    const tax = Math.round(subtotal * store.taxRate) / 100;
    const deliveryFee = fulfilment === 'delivery' && subtotal < store.settings.freeDeliveryAbove ? store.settings.deliveryFee : 0;
    return {
      id: newId('order'), number: `ORD-${1000 + n}`, storeId: store.id, customerId: customer.id,
      customerName: customer.name, customerPhone: customer.phone, items: snap,
      subtotal, discount: 0, tax, deliveryFee, total: subtotal + tax + deliveryFee,
      fulfilment, paymentMethod: fulfilment === 'delivery' ? 'cash_on_delivery' : 'pay_at_store',
      paymentStatus: status === 'completed' ? 'paid_offline' : 'pending_offline', paymentId: null,
      status, couponCode: null, address: fulfilment === 'delivery' ? 'MG Road, Bengaluru' : '', notes: '',
      history: [{ status, at: daysAgo(ago) }], createdAt: daysAgo(ago),
    };
  };
  const cust = users[3], cust2 = users[4];
  const orders = [
    mkOrder(1, restaurant, cust, [[itemOf(restaurant.id, 1), 1], [itemOf(restaurant.id, 3), 2]], 'completed', 6, 'delivery'),
    mkOrder(2, restaurant, cust2, [[itemOf(restaurant.id, 2), 2]], 'completed', 4, 'pickup'),
    mkOrder(3, retail, cust, [[itemOf(retail.id, 0), 1], [itemOf(retail.id, 3), 3]], 'completed', 3, 'delivery'),
    mkOrder(4, salon, cust2, [[itemOf(salon.id, 2), 1]], 'completed', 2, 'in_store'),
    mkOrder(5, restaurant, cust, [[itemOf(restaurant.id, 0), 1], [itemOf(restaurant.id, 1), 1]], 'preparing', 0, 'delivery'),
    mkOrder(6, retail, cust2, [[itemOf(retail.id, 1), 1]], 'pending', 0, 'pickup'),
    mkOrder(7, restaurant, cust2, [[itemOf(restaurant.id, 1), 3]], 'completed', 1, 'dine_in'),
    mkOrder(8, retail, cust, [[itemOf(retail.id, 2), 2], [itemOf(retail.id, 3), 2]], 'completed', 5, 'delivery'),
  ];
  const bookings = [
    { id: newId('book'), number: 'BKG-2001', storeId: salon.id, customerId: cust.id, customerName: cust.name, customerPhone: cust.phone, itemId: itemOf(salon.id, 0).id, itemName: itemOf(salon.id, 0).name, staffId: staff[0].id, staffName: staff[0].name, date: inDays(1), time: '11:00', guests: 1, status: 'confirmed', notes: '', createdAt: daysAgo(1) },
    { id: newId('book'), number: 'BKG-2002', storeId: restaurant.id, customerId: cust.id, customerName: cust.name, customerPhone: cust.phone, itemId: null, itemName: 'Table for 4', staffId: null, staffName: '', date: inDays(2), time: '19:30', guests: 4, status: 'pending', notes: 'Window seat if possible', createdAt: daysAgo(0) },
    { id: newId('book'), number: 'BKG-2003', storeId: salon.id, customerId: cust2.id, customerName: cust2.name, customerPhone: cust2.phone, itemId: itemOf(salon.id, 2).id, itemName: itemOf(salon.id, 2).name, staffId: staff[1].id, staffName: staff[1].name, date: inDays(3), time: '16:00', guests: 1, status: 'pending', notes: '', createdAt: daysAgo(0) },
  ];
  return { users, stores, categories, items, staff, orders, bookings, coupons,
    favorites: [{ id: newId('fav'), userId: cust.id, storeId: salon.id, itemId: null }],
    payments: [], sessions: [] };
}
/**
 * Production-safe starting point: no demo users, no demo stores. If
 * BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD are set, exactly one
 * platform_admin is created from them; otherwise the first store owner
 * self-registers as store_admin and onboards their store.
 */
function emptySeed() {
  const users = [];
  const email = (process.env.BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD || '';
  if (email && password.length >= 10) {
    users.push({ id: newId('user'), name: 'Platform Admin', email, passwordHash: hashPassword(password),
      role: 'platform_admin', storeIds: [], phone: '', loyaltyPoints: 0, notes: '', createdAt: new Date().toISOString() });
  } else if (email || password) {
    console.warn('[security] BOOTSTRAP_ADMIN_EMAIL/PASSWORD ignored: both must be set and the password must be at least 10 characters.');
  }
  return { users, stores: [], categories: [], items: [], staff: [], orders: [], bookings: [],
    coupons: [], favorites: [], payments: [], sessions: [] };
}
module.exports = { seed, emptySeed, makeStore };
