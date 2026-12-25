'use strict';
/* StoreOS white-label frontend — vanilla JS, no build step.
   Two deliberately different experiences:
   - Customer: light, branded storefront (colors come from the store).
   - Admin: dark ops console with sidebar, KPIs and pipelines. */
const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SYMBOLS = { INR: '₹', USD: '$', EUR: '€', GBP: '£', AED: 'د.إ ' };
const money = (n, cur = 'INR') => `${SYMBOLS[cur] || cur + ' '}${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const titleCase = (s) => String(s || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
/** Brand colors land inside CSS: accept only #rrggbb, never arbitrary text. */
const safeColor = (v, fallback) => /^#[0-9a-fA-F]{6}$/.test(v || '') ? v : fallback;
const statusBadge = (s) => `<span class="badge ${['completed', 'confirmed', 'paid_offline'].includes(s) ? 'ok' : ['cancelled', 'no_show'].includes(s) ? 'bad' : 'warn'}">${esc(titleCase(s))}</span>`;

const state = {
  token: localStorage.getItem('storeos_token') || null,
  user: null, view: 'customer', route: 'home', // home | store | orders | bookings | favorites | profile
  stores: [], store: null, catalog: { categories: [], items: [] }, storeStaff: [],
  search: '', typeFilter: '', categoryFilter: '', itemSearch: '',
  cart: JSON.parse(localStorage.getItem('storeos_cart') || '{"storeId":null,"lines":{}}'),
  favorites: [], myOrders: [], myBookings: [], templates: [], paymentConfig: null,
  adminTab: 'overview', adminStoreId: localStorage.getItem('storeos_admin_store') || null,
  admin: {}, adminStores: [], loading: true, error: null, demoMode: false,
};
const isAdminRole = () => state.user && ['platform_admin', 'store_admin', 'staff'].includes(state.user.role);
/** Mirrors the server: staff operate, owners/admins manage. UI hiding is
 *  convenience only — the API enforces this regardless. */
const isManagerRole = () => state.user && ['platform_admin', 'store_admin'].includes(state.user.role);
const adminStore = () => state.adminStores.find(s => s.id === state.adminStoreId) || state.adminStores[0] || null;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `Request failed (${res.status})`);
  return data;
}
function toast(msg, isError = false) {
  const el = document.createElement('div');
  el.className = 'toast' + (isError ? ' error' : ''); el.textContent = msg;
  $('#toast-root').appendChild(el); setTimeout(() => el.remove(), 4200);
}
const failToast = (e) => toast(e.message || String(e), true);
function modal(html, wide = false) {
  $('#modal-root').innerHTML = `<div class="modal-bg" onclick="if(event.target===this)App.closeModal()"><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div></div>`;
}
function confirmDialog(message) {
  return new Promise(resolve => {
    modal(`<h2>Are you sure?</h2><p>${esc(message)}</p>
      <div class="row" style="justify-content:flex-end;margin-top:1rem">
      <button class="btn" onclick="App._confirm(false)">Cancel</button>
      <button class="btn danger" onclick="App._confirm(true)">Yes, continue</button></div>`);
    App._confirm = (v) => { App.closeModal(); resolve(v); };
  });
}
function applyBranding(store) {
  const root = document.documentElement.style;
  root.setProperty('--primary', safeColor(store?.branding?.primary, '#4f46e5'));
  root.setProperty('--accent', safeColor(store?.branding?.accent, '#06b6d4'));
}
const saveCart = () => localStorage.setItem('storeos_cart', JSON.stringify(state.cart));
const cartLines = () => Object.values(state.cart.lines || {});
const cartCount = () => cartLines().reduce((s, l) => s + l.qty, 0);
const cartSubtotal = () => cartLines().reduce((s, l) => s + l.item.price * l.qty, 0);

/* ============================ CUSTOMER VIEWS ============================ */
function topbar() {
  const u = state.user;
  return `<header class="topbar"><div class="topbar-in">
    <a class="logo" href="#" onclick="return App.go('home')">Store<span>OS</span></a>
    <nav class="row" aria-label="Customer">
      <button class="btn small" onclick="App.go('home')">Stores</button>
      ${u ? `<button class="btn small" onclick="App.go('orders')">My Orders</button>
             <button class="btn small" onclick="App.go('bookings')">My Bookings</button>
             <button class="btn small" onclick="App.go('favorites')">♥ Favorites</button>
             <button class="btn small" onclick="App.go('profile')">${esc(u.name.split(' ')[0])} · ${u.loyaltyPoints || 0} pts</button>` : ''}
    </nav>
    <span style="flex:1"></span>
    ${isAdminRole() ? `<button class="btn small accent" onclick="App.setView('admin')">Admin Console →</button>` : ''}
    ${u ? `<button class="btn small" onclick="App.logout()">Logout</button>`
        : `<button class="btn small" onclick="App.authModal('login')">Login</button>
           <button class="btn small primary" onclick="App.authModal('register')">Sign up</button>`}
  </div></header>`;
}
function storeCard(s) {
  const fav = state.favorites.some(f => f.storeId === s.id && !f.itemId);
  return `<article class="card store-card" onclick="App.openStore('${esc(s.id)}')" tabindex="0" aria-label="${esc(s.name)}">
    <div class="store-banner" style="background:linear-gradient(120deg,${safeColor(s.branding.primary, '#4f46e5')},${safeColor(s.branding.accent, '#06b6d4')})">${esc(s.branding.logoInitials || s.name[0])}</div>
    <div class="store-body">
      <div class="row spread"><strong>${esc(s.name)}</strong><span class="badge">${esc(titleCase(s.type))}</span></div>
      <p class="muted" style="margin:.3rem 0">${esc(s.tagline)}</p>
      <p class="muted" style="margin:0">📍 ${esc(s.contact.city)} · ${esc(s.fulfilment.map(titleCase).join(' · '))}</p>
      ${state.user ? `<button class="btn small" style="margin-top:.6rem" onclick="event.stopPropagation();App.toggleFav('${esc(s.id)}')">${fav ? '♥ Favorited' : '♡ Favorite'}</button>` : ''}
    </div></article>`;
}
function customerHome() {
  const types = [...new Set(state.stores.map(s => s.type))];
  let stores = state.stores;
  if (state.typeFilter) stores = stores.filter(s => s.type === state.typeFilter);
  if (state.search) stores = stores.filter(s => `${s.name} ${s.tagline} ${s.contact.city}`.toLowerCase().includes(state.search.toLowerCase()));
  return `${topbar()}<main class="wrap">
    <section class="hero"><span class="badge">White-label platform</span>
      <h1>Every neighbourhood business, one app.</h1>
      <p>Salons, restaurants, retail, clinics, gyms — each store gets its own branding, catalog, bookings and orders. Pick a store to start.</p>
      <div class="row"><input aria-label="Search stores" placeholder="Search stores or city…" value="${esc(state.search)}"
        oninput="state.search=this.value;App.render()" style="max-width:340px"></div>
    </section>
    <div class="row" role="tablist" aria-label="Store types" style="margin-bottom:1rem">
      <button class="chip ${!state.typeFilter ? 'active' : ''}" onclick="state.typeFilter='';App.render()">All</button>
      ${types.map(t => `<button class="chip ${state.typeFilter === t ? 'active' : ''}" onclick="state.typeFilter='${esc(t)}';App.render()">${esc(titleCase(t))}</button>`).join('')}
    </div>
    ${stores.length ? `<div class="grid cols3">${stores.map(storeCard).join('')}</div>`
      : `<div class="empty">No stores match. Try another search.</div>`}
  </main>${cartFab()}`;
}
function cartFab() {
  return cartCount() ? `<button class="btn primary cart-fab" onclick="App.cartDrawer()">🛒 Cart · ${cartCount()} · ${money(cartSubtotal(), state.store?.currency)}</button>` : '';
}
function customerStore() {
  const s = state.store; if (!s) return `${topbar()}<main class="wrap"><div class="empty">Store not found.</div></main>`;
  let items = state.catalog.items;
  if (state.categoryFilter) items = items.filter(i => i.categoryId === state.categoryFilter);
  if (state.itemSearch) items = items.filter(i => `${i.name} ${i.description}`.toLowerCase().includes(state.itemSearch.toLowerCase()));
  const catName = (id) => state.catalog.categories.find(c => c.id === id)?.name || '';
  const todayHours = s.hours[['sun','mon','tue','wed','thu','fri','sat'][new Date().getDay()]] || '';
  return `${topbar()}<main class="wrap">
    <button class="btn small" onclick="App.go('home')">← All stores</button>
    <section class="hero" style="margin-top:1rem;background:linear-gradient(120deg,${safeColor(s.branding.primary, '#4f46e5')},${safeColor(s.branding.accent, '#06b6d4')})">
      <div class="row"><div class="avatar" style="background:rgba(255,255,255,.25);font-size:1.3rem">${esc(s.branding.logoInitials)}</div>
      <div><h1 style="margin:0">${esc(s.name)}</h1><p style="margin:.2rem 0">${esc(s.tagline)}</p></div></div>
      <p>📍 ${esc(s.contact.address)}, ${esc(s.contact.city)} · ☎ ${esc(s.contact.phone)} · 🕘 Today ${esc(todayHours)} · Tax ${s.taxRate}%</p>
      <div class="row">
        ${s.modules.bookings ? `<button class="btn" onclick="App.bookingModal()">📅 Book ${esc(s.terminology.booking)}</button>` : ''}
        ${state.user ? `<button class="btn" onclick="App.toggleFav('${esc(s.id)}')">${state.favorites.some(f => f.storeId === s.id && !f.itemId) ? '♥ Favorited' : '♡ Favorite store'}</button>` : ''}
      </div>
    </section>
    <div class="row spread"><h2>${esc(s.terminology.catalog)}</h2>
      <input aria-label="Search catalog" placeholder="Search ${esc(s.terminology.catalog.toLowerCase())}…" value="${esc(state.itemSearch)}"
        oninput="state.itemSearch=this.value;App.render()" style="max-width:300px"></div>
    <div class="row" style="margin:.6rem 0 1rem">
      <button class="chip ${!state.categoryFilter ? 'active' : ''}" onclick="state.categoryFilter='';App.render()">All</button>
      ${state.catalog.categories.map(c => `<button class="chip ${state.categoryFilter === c.id ? 'active' : ''}" onclick="state.categoryFilter='${esc(c.id)}';App.render()">${esc(c.name)}</button>`).join('')}
    </div>
    ${items.length ? `<div class="grid cols3">${items.map(i => `
      <article class="card item-card">
        <div class="row spread"><span style="font-size:1.6rem">${esc(i.icon || '🧰')}</span><span class="badge">${esc(catName(i.categoryId))}</span></div>
        <strong>${esc(i.name)}</strong><span class="muted">${esc(i.description)}</span>
        <span class="muted">${i.durationMins ? `⏱ ${i.durationMins} min · ` : ''}${i.stock !== null ? (i.stock > 0 ? `${i.stock} in stock` : 'Out of stock') : ''}</span>
        <div class="row spread"><span class="price">${money(i.price, s.currency)}</span>
          <span class="row">
            ${s.modules.bookings && i.durationMins ? `<button class="btn small" onclick="App.bookingModal('${esc(i.id)}')">Book</button>` : ''}
            ${s.modules.orders ? `<button class="btn small primary" ${i.stock === 0 ? 'disabled' : ''} onclick="App.addToCart('${esc(i.id)}')">Add +</button>` : ''}
          </span></div>
      </article>`).join('')}</div>` : `<div class="empty">Nothing here yet — try another category or search.</div>`}
  </main>${cartFab()}`;
}
function orderCard(o, storeName) {
  return `<article class="card" style="margin-bottom:1rem">
    <div class="row spread"><strong>${esc(o.number)}</strong>${statusBadge(o.status)}</div>
    <p class="muted" style="margin:.3rem 0">${esc(storeName || '')} · ${new Date(o.createdAt).toLocaleString()} · ${esc(titleCase(o.fulfilment))} · ${esc(titleCase(o.paymentMethod))} (${esc(titleCase(o.paymentStatus))})</p>
    <ul style="margin:.4rem 0;padding-left:1.1rem">${o.items.map(l => `<li>${esc(l.name)} × ${l.qty} — ${money(l.price * l.qty)}</li>`).join('')}</ul>
    <p style="margin:.3rem 0">Subtotal ${money(o.subtotal)}${o.discount ? ` · Discount −${money(o.discount)} (${esc(o.couponCode)})` : ''} · Tax ${money(o.tax)}${o.deliveryFee ? ` · Delivery ${money(o.deliveryFee)}` : ''} · <strong>Total ${money(o.total)}</strong></p>
    <p class="muted" style="margin:0">${(o.history || []).map(h => `${esc(titleCase(h.status))} ${new Date(h.at).toLocaleTimeString()}`).join(' → ')}</p>
    ${!['completed', 'cancelled'].includes(o.status) ? `<button class="btn small danger" style="margin-top:.6rem" onclick="App.cancelOrder('${esc(o.id)}')">Cancel order</button>` : ''}
  </article>`;
}
function bookingCard(b, storeName) {
  return `<article class="card" style="margin-bottom:1rem">
    <div class="row spread"><strong>${esc(b.number)} · ${esc(b.itemName)}</strong>${statusBadge(b.status)}</div>
    <p class="muted" style="margin:.3rem 0">${esc(storeName || '')} · 📅 ${esc(b.date)} at ${esc(b.time)}${b.staffName ? ` · with ${esc(b.staffName)}` : ''} · Guests ${b.guests}</p>
    ${b.notes ? `<p style="margin:.2rem 0">“${esc(b.notes)}”</p>` : ''}
    ${!['completed', 'cancelled'].includes(b.status) ? `<button class="btn small danger" onclick="App.cancelBooking('${esc(b.id)}')">Cancel booking</button>` : ''}
  </article>`;
}
const storeNameOf = (id) => state.stores.find(s => s.id === id)?.name || 'Store';
function customerList(kind) {
  if (!state.user) return `${topbar()}<main class="wrap"><div class="empty">Please <a href="#" onclick="App.authModal('login');return false">log in</a> to see your ${kind}.</div></main>`;
  let body = '';
  if (kind === 'orders') body = state.myOrders.length ? state.myOrders.map(o => orderCard(o, storeNameOf(o.storeId))).join('') : `<div class="empty">No orders yet. Browse a store and place your first order.</div>`;
  if (kind === 'bookings') body = state.myBookings.length ? state.myBookings.map(b => bookingCard(b, storeNameOf(b.storeId))).join('') : `<div class="empty">No bookings yet.</div>`;
  if (kind === 'favorites') {
    const favStores = state.favorites.filter(f => !f.itemId).map(f => state.stores.find(s => s.id === f.storeId)).filter(Boolean);
    body = favStores.length ? `<div class="grid cols3">${favStores.map(storeCard).join('')}</div>` : `<div class="empty">No favorite stores yet — tap ♡ on any store.</div>`;
  }
  if (kind === 'profile') {
    const u = state.user;
    body = `<div class="grid cols2">
      <form class="card" onsubmit="return App.saveProfile(event)"><h3>Profile</h3>
        <label for="pf-name">Name</label><input id="pf-name" name="name" value="${esc(u.name)}" required>
        <label for="pf-phone">Phone</label><input id="pf-phone" name="phone" value="${esc(u.phone || '')}">
        <label>Email</label><input value="${esc(u.email)}" disabled>
        <label>Role</label><input value="${esc(titleCase(u.role))}" disabled>
        <p><button class="btn primary" type="submit">Save profile</button></p></form>
      <div class="card"><h3>Loyalty</h3><p class="kpi">${u.loyaltyPoints || 0} pts</p>
        <p class="muted">Earn 1 point per ₹10 spent at stores with loyalty enabled. Redemption rules are set per store.</p>
        <h3>Activity</h3><p>${state.myOrders.length} orders · ${state.myBookings.length} bookings · ${state.favorites.length} favorites</p></div>
    </div>`;
  }
  const titles = { orders: 'My Orders', bookings: 'My Bookings', favorites: 'Favorites', profile: 'Profile & Loyalty' };
  return `${topbar()}<main class="wrap"><h1>${titles[kind]}</h1>${body}</main>${cartFab()}`;
}

/* ============================ ADMIN VIEWS ============================ */
const ADMIN_TABS = [
  ['overview', '📊 Overview'], ['orders', '🧾 Orders'], ['bookings', '📅 Bookings'],
  ['catalog', '🗂 Catalog'], ['inventory', '📦 Inventory'], ['staff', '👥 Staff'],
  ['customers', '🧑 Customers'], ['coupons', '🎟 Coupons'], ['reports', '📈 Reports'],
  ['settings', '🎨 Store Settings'], ['payments', '💳 Payments'],
];
function adminShell(content) {
  const s = adminStore();
  return `<div class="admin">
    <aside class="sidebar">
      <div class="logo">Store<span style="color:var(--accent)">OS</span> <span class="badge">Admin</span></div>
      <label for="store-switch" style="color:#94a3b8">Active store</label>
      <select id="store-switch" onchange="App.switchAdminStore(this.value)">
        ${state.adminStores.map(x => `<option value="${esc(x.id)}" ${s && x.id === s.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}
      </select>
      ${isManagerRole() ? `<button class="btn accent" style="width:100%;justify-content:center" onclick="App.onboardModal()">＋ Onboard new store</button>` : ''}
      <nav style="margin-top:1rem" aria-label="Admin">
        ${ADMIN_TABS.filter(([tab]) => isManagerRole() || !['coupons', 'settings', 'payments'].includes(tab))
          .map(([tab, label]) => `<button class="nav-btn ${state.adminTab === tab ? 'active' : ''}" onclick="App.adminGo('${esc(tab)}')">${label}</button>`).join('')}
      </nav>
      <hr style="border-color:#26365c;margin:1rem 0">
      <p style="margin:.2rem 0">${esc(state.user?.name || '')}<br><span class="muted">${esc(titleCase(state.user?.role || ''))}</span></p>
      <button class="nav-btn" onclick="App.setView('customer')">🛍 View storefront</button>
      <button class="nav-btn" onclick="App.logout()">↩ Logout</button>
    </aside>
    <main class="admin-main">${content}</main>
  </div>`;
}
function adminOverview() {
  const s = adminStore(); const o = state.admin.overview;
  if (!s) return adminShell(`<div class="empty">No store yet. Onboard your first store to get started.</div>`);
  if (!o) return adminShell(`<div class="spinner"></div>`);
  const max = Math.max(1, ...o.salesByDay.map(d => d.revenue));
  const k = o.kpis;
  return adminShell(`<h1>${esc(s.name)} — Overview</h1>
    <div class="grid cols4">
      ${[['Revenue (all time)', money(k.revenue, s.currency)], ['Revenue today', money(k.revenueToday, s.currency)],
         ['Open orders', k.openOrders], ['Upcoming bookings', k.upcomingBookings],
         ['Customers', k.customers], ['Avg order value', money(k.avgOrderValue, s.currency)],
         ['Total orders', k.orders], ['Low-stock items', k.lowStock]]
        .map(([label, v]) => `<div class="card"><span class="muted">${label}</span><div class="kpi">${v}</div></div>`).join('')}
    </div>
    <div class="grid cols2" style="margin-top:1rem">
      <div class="card"><h3>Sales — last 7 days</h3>
        <div class="chart">${o.salesByDay.map(d => `<div class="bar-wrap"><div>${money(d.revenue, s.currency)}</div><div class="bar" style="height:${Math.max(4, d.revenue / max * 100)}px"></div><div>${esc(d.date.slice(5))}</div></div>`).join('')}</div></div>
      <div class="card"><h3>Orders by status</h3>
        ${Object.entries(o.ordersByStatus).map(([st, n]) => `<p class="row spread"><span>${statusBadge(st)}</span><strong>${n}</strong></p>`).join('')}
        <h3>Top items</h3>
        ${o.topItems.length ? o.topItems.slice(0, 5).map(i => `<p class="row spread"><span>${esc(i.name)}</span><strong>${money(i.revenue, s.currency)}</strong></p>`).join('') : '<p class="muted">No sales yet.</p>'}
      </div>
    </div>`);
}
function adminOrders() {
  const s = adminStore(); const orders = state.admin.orders || [];
  return adminShell(`<h1>Orders — ${esc(s?.name || '')}</h1>
    ${orders.length ? `<div class="card table-wrap"><table><thead><tr><th>Order</th><th>Customer</th><th>Items</th><th>Total</th><th>Payment</th><th>Status</th></tr></thead><tbody>
      ${orders.map(o => `<tr><td><strong>${esc(o.number)}</strong><br><span class="muted">${new Date(o.createdAt).toLocaleString()}<br>${esc(titleCase(o.fulfilment))}</span></td>
        <td>${esc(o.customerName)}<br><span class="muted">${esc(o.customerPhone)}</span></td>
        <td>${o.items.map(l => `${esc(l.name)} ×${l.qty}`).join('<br>')}</td>
        <td><strong>${money(o.total, s.currency)}</strong>${o.discount ? `<br><span class="muted">−${money(o.discount)} coupon</span>` : ''}</td>
        <td>${esc(titleCase(o.paymentMethod))}<br>${statusBadge(o.paymentStatus)}</td>
        <td><select aria-label="Order status" onchange="App.setOrderStatus('${esc(o.id)}',this.value)">
          ${['pending','confirmed','preparing','ready','completed','cancelled'].map(st => `<option ${st === o.status ? 'selected' : ''}>${esc(st)}</option>`).join('')}
        </select></td></tr>`).join('')}
      </tbody></table></div>` : `<div class="empty">No orders yet for this store.</div>`}`);
}
function adminBookings() {
  const s = adminStore(); const bookings = state.admin.bookings || [];
  return adminShell(`<h1>${esc(s?.terminology.booking || 'Bookings')}s — ${esc(s?.name || '')}</h1>
    ${bookings.length ? `<div class="card table-wrap"><table><thead><tr><th>Booking</th><th>Customer</th><th>When</th><th>With</th><th>Status</th></tr></thead><tbody>
      ${bookings.map(b => `<tr><td><strong>${esc(b.number)}</strong><br>${esc(b.itemName)}</td>
        <td>${esc(b.customerName)}<br><span class="muted">${esc(b.customerPhone)}</span></td>
        <td>${esc(b.date)} ${esc(b.time)}<br><span class="muted">Guests ${b.guests}</span></td>
        <td>${esc(b.staffName || '—')}</td>
        <td><select aria-label="Booking status" onchange="App.setBookingStatus('${esc(b.id)}',this.value)">
          ${['pending','confirmed','completed','cancelled','no_show'].map(st => `<option ${st === b.status ? 'selected' : ''}>${esc(st)}</option>`).join('')}
        </select></td></tr>`).join('')}
      </tbody></table></div>` : `<div class="empty">No bookings yet.</div>`}`);
}
function adminCatalog() {
  const s = adminStore(); const { categories = [], items = [] } = state.admin.catalog || {};
  const catName = (id) => categories.find(c => c.id === id)?.name || '—';
  return adminShell(`<div class="row spread"><h1>${esc(s?.terminology.catalog || 'Catalog')} — ${esc(s?.name || '')}</h1>
    ${isManagerRole() ? `<span class="row"><button class="btn" onclick="App.categoryModal()">＋ Category</button>
    <button class="btn primary" onclick="App.itemModal()">＋ ${esc(s?.terminology.item || 'Item')}</button></span>` : ''}</div>
    <div class="card" style="margin-bottom:1rem"><h3>Categories</h3>
      ${categories.length ? categories.map(c => `<span class="chip" style="margin:.2rem">${esc(c.name)} ${c.active ? '' : '(hidden)'}
        ${isManagerRole() ? `<button class="btn small" onclick="App.categoryModal('${esc(c.id)}')">Edit</button>
        <button class="btn small danger" onclick="App.deleteCategory('${esc(c.id)}')">Delete</button>` : ''}</span>`).join('') : '<p class="muted">No categories yet.</p>'}
    </div>
    ${items.length ? `<div class="card table-wrap"><table><thead><tr><th>Item</th><th>Category</th><th>Price</th><th>Duration</th><th>Stock</th><th>Active</th><th></th></tr></thead><tbody>
      ${items.map(i => `<tr><td>${esc(i.icon || '')} <strong>${esc(i.name)}</strong><br><span class="muted">${esc(i.description)}</span></td>
        <td>${esc(catName(i.categoryId))}</td><td>${money(i.price, s.currency)}</td>
        <td>${i.durationMins ? i.durationMins + ' min' : '—'}</td><td>${i.stock === null ? '—' : i.stock}</td>
        <td>${i.active ? '<span class="badge ok">Active</span>' : '<span class="badge bad">Hidden</span>'}</td>
        <td class="row">${isManagerRole() ? `<button class="btn small" onclick="App.itemModal('${esc(i.id)}')">Edit</button>
        <button class="btn small danger" onclick="App.deleteItem('${esc(i.id)}')">Delete</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : `<div class="empty">Catalog is empty. Add your first ${esc((s?.terminology.item || 'item').toLowerCase())}.</div>`}`);
}
function adminInventory() {
  const s = adminStore(); const items = (state.admin.catalog?.items || []).filter(i => i.stock !== null);
  const low = items.filter(i => i.stock <= 10);
  return adminShell(`<h1>Inventory — ${esc(s?.name || '')}</h1>
    ${low.length ? `<div class="card" style="border-color:#fde68a;background:#fffbeb;margin-bottom:1rem">⚠️ <strong>${low.length} low-stock item(s):</strong> ${low.map(i => `${esc(i.name)} (${i.stock})`).join(', ')}</div>` : ''}
    ${items.length ? `<div class="card table-wrap"><table><thead><tr><th>Item</th><th>SKU</th><th>Stock</th><th>Adjust</th></tr></thead><tbody>
      ${items.map(i => `<tr><td><strong>${esc(i.name)}</strong></td><td>${esc(i.sku || '—')}</td>
        <td>${i.stock <= 10 ? `<span class="badge warn">${i.stock} low</span>` : i.stock}</td>
        <td class="row"><button class="btn small" onclick="App.adjustStock('${esc(i.id)}',-1)">−1</button>
        <button class="btn small" onclick="App.adjustStock('${esc(i.id)}',1)">+1</button>
        <button class="btn small" onclick="App.adjustStock('${esc(i.id)}',10)">+10</button></td></tr>`).join('')}
      </tbody></table></div>` : `<div class="empty">No stock-tracked items. Set a stock quantity on catalog items to track inventory.</div>`}`);
}
function adminStaff() {
  const s = adminStore(); const staff = state.admin.staff || [];
  return adminShell(`<div class="row spread"><h1>${esc(s?.terminology.staff || 'Staff')} — ${esc(s?.name || '')}</h1>
    ${isManagerRole() ? `<button class="btn primary" onclick="App.staffModal()">＋ Add member</button>` : ''}</div>
    ${staff.length ? `<div class="grid cols3">${staff.map(m => `<div class="card">
      <div class="row"><div class="avatar">${esc(m.name.split(' ').map(w => w[0]).slice(0, 2).join(''))}</div>
      <div><strong>${esc(m.name)}</strong><br><span class="muted">${esc(m.title)}</span></div></div>
      <p class="muted">${esc(m.email)}<br>${esc(m.phone)}</p>
      <p>${(m.specialties || []).map(x => `<span class="badge">${esc(x)}</span>`).join(' ')} ${m.active ? '' : '<span class="badge bad">Inactive</span>'}</p>
      ${isManagerRole() ? `<div class="row"><button class="btn small" onclick="App.staffModal('${esc(m.id)}')">Edit</button>
      <button class="btn small danger" onclick="App.deleteStaff('${esc(m.id)}')">Delete</button></div>` : ''}</div>`).join('')}</div>`
    : `<div class="empty">No staff yet.</div>`}`);
}
function adminCustomers() {
  const s = adminStore(); const customers = state.admin.customers || [];
  return adminShell(`<h1>Customers — ${esc(s?.name || '')}</h1>
    ${customers.length ? `<div class="card table-wrap"><table><thead><tr><th>Customer</th><th>Orders</th><th>Total spent</th><th>Loyalty</th><th>Notes</th><th></th></tr></thead><tbody>
      ${customers.map(c => `<tr><td><strong>${esc(c.name)}</strong><br><span class="muted">${esc(c.email)} · ${esc(c.phone || '')}</span></td>
        <td>${c.orderCount}</td><td>${money(c.totalSpent, s.currency)}</td><td>${c.loyaltyPoints || 0} pts</td>
        <td>${esc(c.notes || '—')}</td>
        <td>${isManagerRole() ? `<button class="btn small" onclick="App.customerModal('${esc(c.id)}')">Manage</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>` : `<div class="empty">No customers yet — they appear here after their first order or booking.</div>`}`);
}
function adminCoupons() {
  const s = adminStore(); const coupons = state.admin.coupons || [];
  return adminShell(`<div class="row spread"><h1>Coupons — ${esc(s?.name || '')}</h1>
    <button class="btn primary" onclick="App.couponModal()">＋ New coupon</button></div>
    ${coupons.length ? `<div class="grid cols3">${coupons.map(c => `<div class="card">
      <div class="row spread"><strong style="font-size:1.15rem">${esc(c.code)}</strong>${c.active ? '<span class="badge ok">Active</span>' : '<span class="badge bad">Off</span>'}</div>
      <p>${c.type === 'percent' ? `${c.value}% off` : `${money(c.value, s.currency)} off`} · min order ${money(c.minOrder, s.currency)}<br>
      <span class="muted">Used ${c.usedCount}${c.usageLimit ? ` / ${c.usageLimit}` : ''}${c.expiresAt ? ` · expires ${esc(c.expiresAt)}` : ''}</span></p>
      <div class="row"><button class="btn small" onclick="App.toggleCoupon('${esc(c.id)}',${!c.active})">${c.active ? 'Deactivate' : 'Activate'}</button>
      <button class="btn small danger" onclick="App.deleteCoupon('${esc(c.id)}')">Delete</button></div></div>`).join('')}</div>`
    : `<div class="empty">No coupons yet.</div>`}`);
}
function adminReports() {
  const s = adminStore(); const r = state.admin.overview;
  if (!r) return adminShell(`<div class="spinner"></div>`);
  const maxCat = Math.max(1, ...r.revenueByCategory.map(c => c.revenue));
  return adminShell(`<h1>Reports — ${esc(s?.name || '')}</h1>
    <div class="grid cols2">
      <div class="card"><h3>Revenue by category</h3>
        ${r.revenueByCategory.length ? r.revenueByCategory.map(c => `<p class="row spread"><span>${esc(c.category)}</span><strong>${money(c.revenue, s.currency)}</strong></p>
          <div style="height:8px;background:var(--line);border-radius:99px"><div style="height:8px;width:${c.revenue / maxCat * 100}%;background:var(--primary);border-radius:99px"></div></div>`).join('') : '<p class="muted">No sales yet.</p>'}</div>
      <div class="card"><h3>Top items by revenue</h3>
        ${r.topItems.length ? `<table><tbody>${r.topItems.map((i, n) => `<tr><td>#${n + 1}</td><td>${esc(i.name)}</td><td><strong>${money(i.revenue, s.currency)}</strong></td></tr>`).join('')}</tbody></table>` : '<p class="muted">No sales yet.</p>'}
        <h3>Summary</h3><p>Total revenue <strong>${money(r.kpis.revenue, s.currency)}</strong> · ${r.kpis.orders} orders · AOV ${money(r.kpis.avgOrderValue, s.currency)}</p></div>
    </div>`);
}
function adminSettings() {
  const s = adminStore(); if (!s) return adminShell(`<div class="empty">No store selected.</div>`);
  const mod = (k, label) => `<label class="switch"><input type="checkbox" name="mod_${k}" ${s.modules[k] ? 'checked' : ''}> ${label}</label>`;
  const ful = (k, label) => `<label class="switch"><input type="checkbox" name="ful_${k}" ${s.fulfilment.includes(k) ? 'checked' : ''}> ${label}</label>`;
  return adminShell(`<h1>Store Settings — ${esc(s.name)}</h1>
  <form onsubmit="return App.saveSettings(event)">
    <div class="grid cols2">
      <div class="card"><h3>White-label branding</h3>
        <label for="st-name">Store name</label><input id="st-name" name="name" value="${esc(s.name)}" required>
        <label for="st-tagline">Tagline</label><input id="st-tagline" name="tagline" value="${esc(s.tagline)}">
        <label for="st-initials">Logo initials</label><input id="st-initials" name="logoInitials" maxlength="3" value="${esc(s.branding.logoInitials || '')}">
        <label>Primary color</label><div class="color-row"><input type="color" name="primary" value="${safeColor(s.branding.primary, '#4f46e5')}" oninput="document.documentElement.style.setProperty('--primary',this.value)"><span class="muted">Applied live across storefront & admin</span></div>
        <label>Accent color</label><div class="color-row"><input type="color" name="accent" value="${safeColor(s.branding.accent, '#06b6d4')}" oninput="document.documentElement.style.setProperty('--accent',this.value)"></div>
        <label for="st-type">Business type</label><select id="st-type" name="type">
          ${state.templates.map(t => `<option value="${esc(t.type)}" ${t.type === s.type ? 'selected' : ''}>${esc(t.icon)} ${esc(t.label)}</option>`).join('')}</select>
        <label class="switch" style="margin-top:.8rem"><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> Store is live (visible to customers)</label>
      </div>
      <div class="card"><h3>Terminology (rename anything)</h3>
        ${Object.entries(s.terminology).map(([k, v]) => `<label for="term-${k}">${esc(titleCase(k))}</label><input id="term-${k}" name="term_${k}" value="${esc(v)}">`).join('')}
        <h3>Modules</h3><div class="grid cols2">
          ${mod('orders', 'Orders')}${mod('bookings', 'Bookings')}${mod('inventory', 'Inventory')}${mod('staff', 'Staff')}
          ${mod('coupons', 'Coupons')}${mod('loyalty', 'Loyalty')}${mod('tables', 'Tables')}</div>
        <h3>Fulfilment modes</h3><div class="grid cols2">
          ${ful('delivery', 'Delivery')}${ful('pickup', 'Pickup')}${ful('dine_in', 'Dine-in')}${ful('in_store', 'In-store')}${ful('appointment', 'Appointment')}</div>
      </div>
      <div class="card"><h3>Contact & location</h3>
        <label>Email</label><input name="email" value="${esc(s.contact.email)}">
        <label>Phone</label><input name="phone" value="${esc(s.contact.phone)}">
        <label>Address</label><input name="address" value="${esc(s.contact.address)}">
        <label>City</label><input name="city" value="${esc(s.contact.city)}">
        <h3>Business hours</h3>
        ${Object.entries(s.hours).map(([d, h]) => `<label for="hr-${d}">${esc(titleCase(d))}</label><input id="hr-${d}" name="hours_${d}" value="${esc(h)}" placeholder="09:00-21:00 or Closed">`).join('')}
      </div>
      <div class="card"><h3>Commerce</h3>
        <label>Currency code</label><input name="currency" maxlength="3" value="${esc(s.currency)}">
        <label>Tax rate %</label><input name="taxRate" type="number" step="0.1" min="0" max="50" value="${s.taxRate}">
        <label>Delivery fee</label><input name="deliveryFee" type="number" min="0" value="${s.settings.deliveryFee}">
        <label>Free delivery above</label><input name="freeDeliveryAbove" type="number" min="0" value="${s.settings.freeDeliveryAbove}">
        <label>Minimum delivery order</label><input name="minOrder" type="number" min="0" value="${s.settings.minOrder}">
        <label>Booking slot (minutes)</label><input name="bookingSlotMins" type="number" min="5" value="${s.settings.bookingSlotMins}">
        <label>Tables (restaurant/café)</label><input name="tables" type="number" min="0" value="${s.settings.tables || 0}">
      </div>
    </div>
    <p style="margin-top:1rem"><button class="btn primary" type="submit">💾 Save all settings</button></p>
  </form>`);
}
function adminPayments() {
  const s = adminStore(); const cfg = state.admin.paymentConfig || state.paymentConfig || {};
  const pays = state.admin.payments || [];
  return adminShell(`<h1>Payments — ${esc(s?.name || '')}</h1>
    <div class="grid cols2">
      <div class="card"><h3>Online payments <span class="badge warn">Ready for future development</span></h3>
        <p>The payment API connection is built and waiting: adapter interface in <code>server/payments/</code>,
        endpoints <code>POST /api/payments/intent</code>, <code>/webhook</code> and <code>/:id/refund</code> return
        <code>501 not_configured</code> until a provider is wired — no fake charges, ever.</p>
        <table><tbody>
          <tr><td>Provider</td><td><strong>${esc(cfg.provider || 'Not set')}</strong></td></tr>
          <tr><td>Mode</td><td>${esc(cfg.mode || 'test')}</td></tr>
          <tr><td>Currency</td><td>${esc(cfg.currency || 'INR')}</td></tr>
          <tr><td>Online enabled</td><td>${cfg.onlineEnabled ? '<span class="badge ok">Yes</span>' : '<span class="badge warn">No</span>'}</td></tr>
          <tr><td>Planned providers</td><td>${esc((cfg.plannedProviders || []).join(', '))}</td></tr>
        </tbody></table>
        <p class="muted">To go live later: set <code>PAYMENT_PROVIDER</code>, <code>PAYMENT_API_KEY</code>,
        <code>PAYMENT_API_SECRET</code>, <code>PAYMENT_WEBHOOK_SECRET</code> (see <code>.env.example</code>) and implement
        the adapter — full guide in <code>docs/PAYMENTS.md</code>.</p>
        <button class="btn" onclick="App.testPaymentIntent()">Test payment intent endpoint</button>
        <p id="pay-test-result" class="muted"></p>
      </div>
      <div class="card"><h3>Offline methods (live today)</h3>
        <p><span class="badge ok">Pay at store</span> <span class="badge ok">Cash on delivery</span></p>
        <p class="muted">Checkout completes end-to-end with these; orders track <code>paymentStatus</code> from
        <code>pending_offline</code> to <code>paid_offline</code> on completion.</p>
        <h3>Recent payment records</h3>
        ${pays.length ? `<div class="table-wrap"><table><thead><tr><th>Method</th><th>Amount</th><th>Status</th><th>When</th></tr></thead><tbody>
          ${pays.slice(-10).reverse().map(pay => `<tr><td>${esc(titleCase(pay.method))}</td><td>${money(pay.amount, pay.currency)}</td><td>${statusBadge(pay.status)}</td><td>${new Date(pay.createdAt).toLocaleString()}</td></tr>`).join('')}
          </tbody></table></div>` : '<p class="muted">No payment records yet.</p>'}
      </div>
    </div>`);
}

/* ============================ ACTIONS ============================ */
async function loadStores() {
  const q = state.view === 'admin' && state.user ? '?mine=1' : '';
  const { stores } = await api(`/api/stores${q}`);
  // Admins also need public list names for customer views; merge by id.
  if (q) {
    // Admin switcher lists only stores this user operates; the merged
    // public list is just for customer-facing names.
    state.adminStores = stores;
    const pub = await api('/api/stores'); const ids = new Set(stores.map(s => s.id));
    state.stores = [...stores, ...pub.stores.filter(s => !ids.has(s.id))];
  } else state.stores = stores;
  if (!state.adminStoreId || !state.adminStores.some(s => s.id === state.adminStoreId))
    state.adminStoreId = state.adminStores[0]?.id || null;
}
async function loadMine() {
  if (!state.user) { state.myOrders = []; state.myBookings = []; state.favorites = []; return; }
  const [o, b, f] = await Promise.all([api('/api/orders?mine=1'), api('/api/bookings?mine=1'), api('/api/favorites')]);
  state.myOrders = o.orders; state.myBookings = b.bookings; state.favorites = f.favorites;
}
async function loadAdminTab() {
  const s = adminStore(); if (!s) return;
  applyBranding(s);
  const tab = state.adminTab;
  try {
    if (tab === 'overview' || tab === 'reports') state.admin.overview = await api(`/api/admin/overview?storeId=${esc(s.id)}`);
    if (tab === 'orders') state.admin.orders = (await api(`/api/orders?storeId=${esc(s.id)}`)).orders;
    if (tab === 'bookings') state.admin.bookings = (await api(`/api/bookings?storeId=${esc(s.id)}`)).bookings;
    if (tab === 'catalog' || tab === 'inventory') state.admin.catalog = await api(`/api/stores/${esc(s.id)}/catalog?all=1`);
    if (tab === 'staff') state.admin.staff = (await api(`/api/stores/${esc(s.id)}/staff`)).staff;
    if (tab === 'customers') state.admin.customers = (await api(`/api/admin/customers?storeId=${esc(s.id)}`)).customers;
    if (tab === 'coupons') state.admin.coupons = (await api(`/api/stores/${esc(s.id)}/coupons`)).coupons;
    if (tab === 'payments') { const r = await api(`/api/payments?storeId=${esc(s.id)}`); state.admin.payments = r.payments; state.admin.paymentConfig = r.config; }
  } catch (e) { failToast(e); }
}
function render() {
  const app = $('#app');
  if (state.loading) { app.innerHTML = '<div class="spinner" role="status" aria-label="Loading"></div>'; return; }
  if (state.error) { app.innerHTML = `<main class="wrap"><div class="empty">⚠️ ${esc(state.error)}<br><button class="btn primary" style="margin-top:1rem" onclick="App.init()">Retry</button></div></main>`; return; }
  if (state.view === 'admin' && isAdminRole()) {
    const views = { overview: adminOverview, orders: adminOrders, bookings: adminBookings, catalog: adminCatalog,
      inventory: adminInventory, staff: adminStaff, customers: adminCustomers, coupons: adminCoupons,
      reports: adminReports, settings: adminSettings, payments: adminPayments };
    app.innerHTML = (views[state.adminTab] || adminOverview)();
    return;
  }
  if (state.route === 'store') app.innerHTML = customerStore();
  else if (['orders', 'bookings', 'favorites', 'profile'].includes(state.route)) app.innerHTML = customerList(state.route);
  else app.innerHTML = customerHome();
}
const formData = (form) => Object.fromEntries(new FormData(form).entries());

const App = {
  render,
  closeModal() { $('#modal-root').innerHTML = ''; },
  async init() {
    state.loading = true; state.error = null; render();
    try {
      const [tpl, pay, health] = await Promise.all([api('/api/templates'), api('/api/payments/config'), api('/api/health')]);
      state.templates = tpl.templates; state.paymentConfig = pay.payment; state.demoMode = Boolean(health.demoMode);
      if (state.token) {
        try { state.user = (await api('/api/auth/me')).user; }
        catch { state.token = null; localStorage.removeItem('storeos_token'); }
      }
      await loadStores(); await loadMine();
      if (isAdminRole() && state.view === 'admin') await loadAdminTab();
    } catch (e) { state.error = e.message; }
    state.loading = false; render();
  },
  async go(route) { state.route = route; state.view = 'customer'; applyBranding(route === 'store' ? state.store : null); if (route !== 'home') await loadMine(); render(); return false; },
  async setView(view) {
    state.view = view;
    if (view === 'admin') { await loadStores(); await loadAdminTab(); }
    else applyBranding(state.route === 'store' ? state.store : null);
    render();
  },
  async openStore(id) {
    try {
      const [{ store }, catalog, staff] = await Promise.all([
        api(`/api/stores/${id}`), api(`/api/stores/${id}/catalog`), api(`/api/stores/${id}/staff`)]);
      state.store = store; state.catalog = catalog; state.storeStaff = staff.staff;
      state.categoryFilter = ''; state.itemSearch = ''; state.route = 'store';
      applyBranding(store); render(); window.scrollTo(0, 0);
    } catch (e) { failToast(e); }
  },
  /* ----- auth ----- */
  authModal(mode) {
    const demo = [['admin@demo.local', 'Admin123!', 'Platform Admin'], ['owner@demo.local', 'Owner123!', 'Store Admin'],
      ['staff@demo.local', 'Staff123!', 'Staff'], ['customer@demo.local', 'Customer123!', 'Customer']];
    modal(`<h2>${mode === 'login' ? 'Welcome back' : 'Create account'}</h2>
      <form onsubmit="return App.authSubmit(event,'${mode}')">
        ${mode === 'register' ? `<label for="au-name">Name</label><input id="au-name" name="name" required>
          <label for="au-role">I am a</label><select id="au-role" name="role">
            <option value="customer">Customer</option><option value="store_admin">Store owner (onboard my business)</option></select>` : ''}
        <label for="au-email">Email</label><input id="au-email" name="email" type="email" required>
        <label for="au-pass">Password</label><input id="au-pass" name="password" type="password" required ${mode === 'register' ? 'minlength="10"' : ''}>
        ${mode === 'register' ? '<p class="muted">At least 10 characters, including a letter and a number.</p>' : ''}
        <p><button class="btn primary" type="submit" style="width:100%;justify-content:center">${mode === 'login' ? 'Login' : 'Sign up'}</button></p>
      </form>
      <p class="muted">${mode === 'login' ? `New here? <a href="#" onclick="App.authModal('register');return false">Sign up</a>`
        : `Already registered? <a href="#" onclick="App.authModal('login');return false">Login</a>`}</p>
      ${state.demoMode ? `<h3>Demo logins (one click)</h3>
      <div class="demo-logins">${demo.map(([e, p, label]) => `<button class="btn" onclick="App.demoLogin('${e}','${p}')">${label} — ${e}</button>`).join('')}</div>` : ''}`);
  },
  async authSubmit(ev, mode) {
    ev.preventDefault();
    try {
      const r = await api(`/api/auth/${mode}`, { method: 'POST', body: formData(ev.target) });
      await App._loggedIn(r);
    } catch (e) { failToast(e); }
    return false;
  },
  async demoLogin(email, password) {
    try { await App._loggedIn(await api('/api/auth/login', { method: 'POST', body: { email, password } })); }
    catch (e) { failToast(e); }
  },
  async _loggedIn(r) {
    state.token = r.token; state.user = r.user;
    localStorage.setItem('storeos_token', r.token);
    App.closeModal(); toast(`Welcome, ${r.user.name}!`);
    if (isAdminRole()) { state.view = 'admin'; await loadStores(); await loadAdminTab(); }
    await loadMine(); render();
  },
  async logout() {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* already out */ }
    state.token = null; state.user = null; state.view = 'customer'; state.route = 'home'; state.adminStores = []; state.admin = {};
    localStorage.removeItem('storeos_token'); applyBranding(null);
    await loadStores(); render(); toast('Logged out');
  },
  async saveProfile(ev) {
    ev.preventDefault();
    try { state.user = (await api('/api/profile', { method: 'PATCH', body: formData(ev.target) })).user; toast('Profile saved'); render(); }
    catch (e) { failToast(e); }
    return false;
  },
  async toggleFav(storeId) {
    try { await api('/api/favorites', { method: 'POST', body: { storeId } }); await loadMine(); render(); }
    catch (e) { failToast(e); }
  },
  /* ----- cart & checkout ----- */
  addToCart(itemId) {
    const item = state.catalog.items.find(i => i.id === itemId); if (!item) return;
    if (state.cart.storeId && state.cart.storeId !== state.store.id && cartCount()) {
      if (!confirm('Cart has items from another store. Start a new cart for this store?')) return;
      state.cart = { storeId: state.store.id, lines: {} };
    }
    state.cart.storeId = state.store.id;
    const line = state.cart.lines[itemId] || { item, qty: 0 };
    line.qty += 1; state.cart.lines[itemId] = line; saveCart(); render();
    toast(`${item.name} added to cart`);
  },
  setQty(itemId, qty) {
    if (qty <= 0) delete state.cart.lines[itemId];
    else if (state.cart.lines[itemId]) state.cart.lines[itemId].qty = qty;
    saveCart(); App.cartDrawer(); render();
  },
  cartDrawer() {
    const s = state.stores.find(x => x.id === state.cart.storeId) || state.store;
    const lines = cartLines();
    $('#modal-root').innerHTML = `<div class="drawer" onclick="if(event.target===this)App.closeModal()">
      <div class="drawer-panel" role="dialog" aria-label="Cart">
        <div class="row spread"><h2>🛒 Your cart</h2><button class="btn small" onclick="App.closeModal()">✕ Close</button></div>
        ${s ? `<p class="muted">${esc(s.name)}</p>` : ''}
        ${lines.length ? lines.map(l => `<div class="row spread" style="padding:.6rem 0;border-bottom:1px solid var(--line)">
            <span><strong>${esc(l.item.name)}</strong><br><span class="muted">${money(l.item.price, s?.currency)} each</span></span>
            <span class="qty"><button aria-label="Decrease" onclick="App.setQty('${l.item.id}',${l.qty - 1})">−</button>${l.qty}
            <button aria-label="Increase" onclick="App.setQty('${l.item.id}',${l.qty + 1})">+</button></span>
            <strong>${money(l.item.price * l.qty, s?.currency)}</strong></div>`).join('')
          + `<p class="row spread" style="font-size:1.1rem"><span>Subtotal</span><strong>${money(cartSubtotal(), s?.currency)}</strong></p>
             <p class="muted">Tax, delivery fee and coupons are applied at checkout.</p>
             <button class="btn primary" style="width:100%;justify-content:center" onclick="App.checkoutModal()">Checkout →</button>`
          : '<div class="empty">Your cart is empty.</div>'}
      </div></div>`;
  },
  checkoutModal() {
    const s = state.stores.find(x => x.id === state.cart.storeId);
    if (!s) return toast('Cart is empty', true);
    modal(`<h2>Checkout — ${esc(s.name)}</h2>
      <p>${cartLines().map(l => `${esc(l.item.name)} ×${l.qty}`).join(', ')}<br><strong>Subtotal ${money(cartSubtotal(), s.currency)}</strong> <span class="muted">(+ ${s.taxRate}% tax)</span></p>
      <form onsubmit="return App.placeOrder(event)">
        <label for="co-name">Your name</label><input id="co-name" name="customerName" value="${esc(state.user?.name || '')}" required>
        <label for="co-phone">Phone</label><input id="co-phone" name="customerPhone" value="${esc(state.user?.phone || '')}">
        <label for="co-ful">Fulfilment</label><select id="co-ful" name="fulfilment">
          ${s.fulfilment.map(f => `<option value="${esc(f)}">${titleCase(f)}</option>`).join('')}</select>
        <label for="co-addr">Delivery address (if delivery)</label><input id="co-addr" name="address">
        <label for="co-coupon">Coupon code (try WELCOME10)</label>
        <div class="row"><input id="co-coupon" name="couponCode" style="flex:1"><button class="btn" type="button" onclick="App.checkCoupon('${esc(s.id)}')">Apply</button></div>
        <p id="coupon-result" class="muted"></p>
        <label>Payment</label>
        <label class="switch"><input type="radio" name="paymentMethod" value="pay_at_store" checked> Pay at store</label>
        <label class="switch"><input type="radio" name="paymentMethod" value="cash_on_delivery"> Cash on delivery</label>
        <label class="switch" style="opacity:.55"><input type="radio" disabled> Pay online (card/UPI) — coming soon, API ready</label>
        <label for="co-notes">Notes</label><input id="co-notes" name="notes">
        <p><button class="btn primary" type="submit" style="width:100%;justify-content:center">Place order</button></p>
      </form>`);
  },
  async checkCoupon(storeId) {
    const code = $('#co-coupon').value.trim();
    try {
      const r = await api('/api/coupons/validate', { method: 'POST', body: { storeId, code, subtotal: cartSubtotal() } });
      $('#coupon-result').textContent = `✅ ${r.coupon.code} applied — you save ${money(r.discount)}`;
    } catch (e) { $('#coupon-result').textContent = `⚠️ ${e.message}`; }
  },
  async placeOrder(ev) {
    ev.preventDefault();
    const f = formData(ev.target);
    try {
      const { order } = await api('/api/orders', { method: 'POST', body: {
        storeId: state.cart.storeId, items: cartLines().map(l => ({ itemId: l.item.id, qty: l.qty })),
        fulfilment: f.fulfilment, paymentMethod: f.paymentMethod, couponCode: f.couponCode || undefined,
        customerName: f.customerName, customerPhone: f.customerPhone, address: f.address, notes: f.notes } });
      state.cart = { storeId: null, lines: {} }; saveCart();
      if (state.user) state.user = (await api('/api/auth/me')).user;
      App.closeModal(); toast(`🎉 Order ${order.number} placed! Total ${money(order.total)}`);
      await loadMine(); state.route = state.user ? 'orders' : 'home'; render();
    } catch (e) { failToast(e); }
    return false;
  },
  async cancelOrder(id) {
    if (!await confirmDialog('Cancel this order? Stock will be restored.')) return;
    try { await api(`/api/orders/${id}/cancel`, { method: 'POST' }); toast('Order cancelled'); await loadMine(); render(); }
    catch (e) { failToast(e); }
  },
  /* ----- bookings ----- */
  bookingModal(itemId) {
    const s = state.store; if (!s) return;
    const bookable = state.catalog.items.filter(i => i.durationMins);
    const slots = ['09:00','10:00','11:00','12:00','13:00','14:00','15:00','16:00','17:00','18:00','19:00','19:30','20:00'];
    modal(`<h2>Book ${esc(s.terminology.booking)} — ${esc(s.name)}</h2>
      <form onsubmit="return App.placeBooking(event)">
        <label for="bk-item">${esc(s.terminology.item)} ${s.modules.tables ? '(optional — leave blank for a table)' : ''}</label>
        <select id="bk-item" name="itemId"><option value="">${s.modules.tables ? 'Table reservation' : 'General ' + esc(s.terminology.booking)}</option>
          ${bookable.map(i => `<option value="${esc(i.id)}" ${i.id === itemId ? 'selected' : ''}>${esc(i.name)} — ${money(i.price, s.currency)} (${i.durationMins} min)</option>`).join('')}</select>
        ${state.storeStaff.length ? `<label for="bk-staff">${esc(s.terminology.staff)} preference</label>
          <select id="bk-staff" name="staffId"><option value="">No preference</option>
          ${state.storeStaff.map(m => `<option value="${esc(m.id)}">${esc(m.name)} — ${esc(m.title)}</option>`).join('')}</select>` : ''}
        <label for="bk-date">Date</label><input id="bk-date" name="date" type="date" required min="${new Date().toISOString().slice(0, 10)}">
        <label for="bk-time">Time</label><select id="bk-time" name="time">${slots.map(t => `<option>${t}</option>`).join('')}</select>
        <label for="bk-guests">Guests</label><input id="bk-guests" name="guests" type="number" min="1" value="1">
        <label for="bk-name">Your name</label><input id="bk-name" name="customerName" value="${esc(state.user?.name || '')}" required>
        <label for="bk-phone">Phone</label><input id="bk-phone" name="customerPhone" value="${esc(state.user?.phone || '')}">
        <label for="bk-notes">Notes</label><input id="bk-notes" name="notes">
        <p><button class="btn primary" type="submit" style="width:100%;justify-content:center">Confirm booking</button></p>
      </form>`);
  },
  async placeBooking(ev) {
    ev.preventDefault(); const f = formData(ev.target);
    try {
      const { booking } = await api('/api/bookings', { method: 'POST', body: { storeId: state.store.id, ...f, itemId: f.itemId || undefined, staffId: f.staffId || undefined } });
      App.closeModal(); toast(`🎉 Booking ${booking.number} requested for ${booking.date} ${booking.time}`);
      await loadMine(); if (state.user) state.route = 'bookings'; render();
    } catch (e) { failToast(e); }
    return false;
  },
  async cancelBooking(id) {
    if (!await confirmDialog('Cancel this booking?')) return;
    try { await api(`/api/bookings/${id}/cancel`, { method: 'POST' }); toast('Booking cancelled'); await loadMine(); render(); }
    catch (e) { failToast(e); }
  },
  /* ----- admin actions ----- */
  async adminGo(tab) { state.adminTab = tab; render(); await loadAdminTab(); render(); },
  async switchAdminStore(id) {
    state.adminStoreId = id; localStorage.setItem('storeos_admin_store', id);
    state.admin = {}; render(); await loadAdminTab(); render();
  },
  async setOrderStatus(id, status) {
    try { await api(`/api/orders/${id}/status`, { method: 'PATCH', body: { status } }); toast(`Order → ${titleCase(status)}`); }
    catch (e) { failToast(e); }
    await loadAdminTab(); render();
  },
  async setBookingStatus(id, status) {
    try { await api(`/api/bookings/${id}/status`, { method: 'PATCH', body: { status } }); toast(`Booking → ${titleCase(status)}`); }
    catch (e) { failToast(e); }
    await loadAdminTab(); render();
  },
  categoryModal(id) {
    const c = (state.admin.catalog?.categories || []).find(x => x.id === id);
    modal(`<h2>${c ? 'Edit' : 'New'} category</h2>
      <form onsubmit="return App.saveCategory(event,'${id || ''}')">
        <label for="cat-name">Name</label><input id="cat-name" name="name" required value="${esc(c?.name || '')}">
        <label class="switch" style="margin-top:.7rem"><input type="checkbox" name="active" ${!c || c.active ? 'checked' : ''}> Visible to customers</label>
        <p><button class="btn primary" type="submit">Save category</button></p></form>`);
  },
  async saveCategory(ev, id) {
    ev.preventDefault(); const f = formData(ev.target);
    try {
      const body = { name: f.name, active: Boolean(f.active) };
      if (id) await api(`/api/categories/${id}`, { method: 'PATCH', body });
      else await api(`/api/stores/${adminStore().id}/categories`, { method: 'POST', body });
      App.closeModal(); toast('Category saved'); await loadAdminTab(); render();
    } catch (e) { failToast(e); }
    return false;
  },
  async deleteCategory(id) {
    if (!await confirmDialog('Delete this category? Items keep existing but lose their category.')) return;
    try { await api(`/api/categories/${id}`, { method: 'DELETE' }); toast('Category deleted'); await loadAdminTab(); render(); }
    catch (e) { failToast(e); }
  },
  itemModal(id) {
    const s = adminStore(); const { categories = [], items = [] } = state.admin.catalog || {};
    const i = items.find(x => x.id === id);
    modal(`<h2>${i ? 'Edit' : 'New'} ${esc(s.terminology.item)}</h2>
      <form onsubmit="return App.saveItem(event,'${id || ''}')">
        <label for="it-name">Name</label><input id="it-name" name="name" required value="${esc(i?.name || '')}">
        <label for="it-desc">Description</label><textarea id="it-desc" name="description" rows="2">${esc(i?.description || '')}</textarea>
        <div class="grid cols2">
          <span><label for="it-price">Price (${esc(s.currency)})</label><input id="it-price" name="price" type="number" step="0.01" min="0" required value="${i?.price ?? ''}"></span>
          <span><label for="it-cat">Category</label><select id="it-cat" name="categoryId">
            <option value="">— None —</option>
            ${categories.map(c => `<option value="${esc(c.id)}" ${i?.categoryId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></span>
          <span><label for="it-dur">Duration mins (services)</label><input id="it-dur" name="durationMins" type="number" min="0" value="${i?.durationMins ?? ''}"></span>
          <span><label for="it-stock">Stock (blank = untracked)</label><input id="it-stock" name="stock" type="number" min="0" value="${i?.stock ?? ''}"></span>
          <span><label for="it-sku">SKU</label><input id="it-sku" name="sku" value="${esc(i?.sku || '')}"></span>
          <span><label for="it-icon">Icon (emoji)</label><input id="it-icon" name="icon" maxlength="4" value="${esc(i?.icon || '')}"></span>
        </div>
        <label for="it-variants">Variants (comma separated, e.g. Small, Large)</label>
        <input id="it-variants" name="variants" value="${esc((i?.variants || []).map(v => v.name || v).join(', '))}">
        <label for="it-addons">Add-ons (name:price, comma separated)</label>
        <input id="it-addons" name="addons" value="${esc((i?.addons || []).map(a => `${a.name}:${a.price}`).join(', '))}">
        <label class="switch" style="margin-top:.7rem"><input type="checkbox" name="active" ${!i || i.active ? 'checked' : ''}> Active / visible</label>
        <p><button class="btn primary" type="submit">Save ${esc(s.terminology.item)}</button></p></form>`, true);
  },
  async saveItem(ev, id) {
    ev.preventDefault(); const f = formData(ev.target);
    const body = { ...f, price: Number(f.price),
      durationMins: f.durationMins === '' ? null : Number(f.durationMins),
      stock: f.stock === '' ? null : Number(f.stock), active: Boolean(f.active),
      categoryId: f.categoryId || null,
      variants: f.variants.split(',').map(x => x.trim()).filter(Boolean).map(name => ({ name })),
      addons: f.addons.split(',').map(x => x.trim()).filter(Boolean).map(x => { const [name, price] = x.split(':'); return { name: (name || '').trim(), price: Number(price) || 0 }; }) };
    try {
      if (id) await api(`/api/items/${id}`, { method: 'PATCH', body });
      else await api(`/api/stores/${adminStore().id}/items`, { method: 'POST', body });
      App.closeModal(); toast('Item saved'); await loadAdminTab(); render();
    } catch (e) { failToast(e); }
    return false;
  },
  async deleteItem(id) {
    if (!await confirmDialog('Delete this catalog item permanently?')) return;
    try { await api(`/api/items/${id}`, { method: 'DELETE' }); toast('Item deleted'); await loadAdminTab(); render(); }
    catch (e) { failToast(e); }
  },
  async adjustStock(id, delta) {
    try { await api(`/api/items/${id}/adjust-stock`, { method: 'POST', body: { delta } }); await loadAdminTab(); render(); }
    catch (e) { failToast(e); }
  },
  staffModal(id) {
    const m = (state.admin.staff || []).find(x => x.id === id);
    modal(`<h2>${m ? 'Edit' : 'Add'} team member</h2>
      <form onsubmit="return App.saveStaff(event,'${id || ''}')">
        <label for="sf-name">Name</label><input id="sf-name" name="name" required value="${esc(m?.name || '')}">
        <label for="sf-title">Title / role</label><input id="sf-title" name="title" value="${esc(m?.title || '')}">
        <label for="sf-email">Email</label><input id="sf-email" name="email" type="email" value="${esc(m?.email || '')}">
        <label for="sf-phone">Phone</label><input id="sf-phone" name="phone" value="${esc(m?.phone || '')}">
        <label for="sf-spec">Specialties (comma separated)</label><input id="sf-spec" name="specialties" value="${esc((m?.specialties || []).join(', '))}">
        <label class="switch" style="margin-top:.7rem"><input type="checkbox" name="active" ${!m || m.active ? 'checked' : ''}> Active (bookable)</label>
        <p><button class="btn primary" type="submit">Save member</button></p></form>`);
  },
  async saveStaff(ev, id) {
    ev.preventDefault(); const f = formData(ev.target);
    const body = { ...f, active: Boolean(f.active) };
    try {
      if (id) await api(`/api/staff/${id}`, { method: 'PATCH', body });
      else await api(`/api/stores/${adminStore().id}/staff`, { method: 'POST', body });
      App.closeModal(); toast('Staff saved'); await loadAdminTab(); render();
    } catch (e) { failToast(e); }
    return false;
  },
  async deleteStaff(id) {
    if (!await confirmDialog('Remove this team member?')) return;
    try { await api(`/api/staff/${id}`, { method: 'DELETE' }); toast('Removed'); await loadAdminTab(); render(); }
    catch (e) { failToast(e); }
  },
  customerModal(id) {
    const c = (state.admin.customers || []).find(x => x.id === id); if (!c) return;
    modal(`<h2>${esc(c.name)}</h2><p class="muted">${esc(c.email)} · ${c.orderCount} orders · ${money(c.totalSpent)} spent</p>
      <form onsubmit="return App.saveCustomer(event,'${id}')">
        <label for="cu-notes">CRM notes</label><textarea id="cu-notes" name="notes" rows="3">${esc(c.notes || '')}</textarea>
        <label for="cu-loyalty">Loyalty points</label><input id="cu-loyalty" name="loyaltyPoints" type="number" min="0" value="${c.loyaltyPoints || 0}">
        <p><button class="btn primary" type="submit">Save customer</button></p></form>`);
  },
  async saveCustomer(ev, id) {
    ev.preventDefault(); const f = formData(ev.target);
    try { await api(`/api/admin/customers/${id}`, { method: 'PATCH', body: { notes: f.notes, loyaltyPoints: Number(f.loyaltyPoints) } });
      App.closeModal(); toast('Customer updated'); await loadAdminTab(); render(); }
    catch (e) { failToast(e); }
    return false;
  },
  couponModal() {
    modal(`<h2>New coupon</h2>
      <form onsubmit="return App.saveCoupon(event)">
        <label for="cp-code">Code</label><input id="cp-code" name="code" required placeholder="FESTIVE20">
        <label for="cp-type">Type</label><select id="cp-type" name="type"><option value="percent">Percent off</option><option value="flat">Flat amount off</option></select>
        <label for="cp-value">Value</label><input id="cp-value" name="value" type="number" min="1" required>
        <label for="cp-min">Minimum order</label><input id="cp-min" name="minOrder" type="number" min="0" value="0">
        <label for="cp-exp">Expires</label><input id="cp-exp" name="expiresAt" type="date">
        <label for="cp-limit">Usage limit (blank = unlimited)</label><input id="cp-limit" name="usageLimit" type="number" min="1">
        <p><button class="btn primary" type="submit">Create coupon</button></p></form>`);
  },
  async saveCoupon(ev) {
    ev.preventDefault(); const f = formData(ev.target);
    try { await api(`/api/stores/${adminStore().id}/coupons`, { method: 'POST', body: {
        code: f.code, type: f.type, value: Number(f.value), minOrder: Number(f.minOrder || 0),
        expiresAt: f.expiresAt || null, usageLimit: f.usageLimit ? Number(f.usageLimit) : null } });
      App.closeModal(); toast('Coupon created'); await loadAdminTab(); render(); }
    catch (e) { failToast(e); }
    return false;
  },
  async toggleCoupon(id, active) {
    try { await api(`/api/coupons/${id}`, { method: 'PATCH', body: { active } }); await loadAdminTab(); render(); }
    catch (e) { failToast(e); }
  },
  async deleteCoupon(id) {
    if (!await confirmDialog('Delete this coupon?')) return;
    try { await api(`/api/coupons/${id}`, { method: 'DELETE' }); toast('Coupon deleted'); await loadAdminTab(); render(); }
    catch (e) { failToast(e); }
  },
  async saveSettings(ev) {
    ev.preventDefault(); const f = formData(ev.target); const s = adminStore();
    const modules = {}, fulfilment = [], terminology = {}, hours = {};
    for (const k of Object.keys(s.modules)) modules[k] = Boolean(f[`mod_${k}`]);
    for (const k of ['delivery', 'pickup', 'dine_in', 'in_store', 'appointment']) if (f[`ful_${k}`]) fulfilment.push(k);
    for (const k of Object.keys(s.terminology)) terminology[k] = f[`term_${k}`] || s.terminology[k];
    for (const d of Object.keys(s.hours)) hours[d] = f[`hours_${d}`] || s.hours[d];
    try {
      const { store } = await api(`/api/stores/${esc(s.id)}`, { method: 'PATCH', body: {
        name: f.name, tagline: f.tagline, type: f.type, currency: f.currency.toUpperCase(),
        taxRate: Number(f.taxRate), active: Boolean(f.active),
        branding: { logoInitials: f.logoInitials, primary: f.primary, accent: f.accent },
        terminology, modules, fulfilment, hours,
        contact: { email: f.email, phone: f.phone, address: f.address, city: f.city },
        settings: { deliveryFee: Number(f.deliveryFee), freeDeliveryAbove: Number(f.freeDeliveryAbove),
          minOrder: Number(f.minOrder), bookingSlotMins: Number(f.bookingSlotMins), tables: Number(f.tables) } } });
      state.stores = state.stores.map(x => x.id === store.id ? store : x);
      applyBranding(store); toast('🎨 Store settings saved — branding applied live'); render();
    } catch (e) { failToast(e); }
    return false;
  },
  async testPaymentIntent() {
    const el = $('#pay-test-result');
    try {
      const r = await api('/api/payments/intent', { method: 'POST', body: { method: 'online', amount: 100, storeId: adminStore()?.id } });
      el.textContent = `✅ ${JSON.stringify(r)}`;
    } catch (e) { el.textContent = `ℹ️ Expected until a provider is wired: ${e.message}`; }
  },
  /* ----- onboarding wizard ----- */
  onboardModal() {
    modal(`<h2>Onboard a new store</h2>
      <p class="muted">Pick a business type — terminology, categories, modules and a starter catalog are set up for you. Everything stays fully editable afterwards.</p>
      <form onsubmit="return App.createStore(event)">
        <div class="grid cols2" role="radiogroup" aria-label="Business type">
          ${state.templates.map((t, i) => `<label class="card" style="cursor:pointer;margin:0">
            <input type="radio" name="type" value="${esc(t.type)}" ${i === 0 ? 'checked' : ''} style="width:auto">
            <strong>${esc(t.icon)} ${esc(t.label)}</strong><br>
            <span class="muted">${esc(t.terminology.catalog)} · ${esc(t.terminology.booking)} · ${esc(t.fulfilment.map(titleCase).join(', '))}</span></label>`).join('')}
        </div>
        <label for="ob-name">Store name</label><input id="ob-name" name="name" required placeholder="e.g. Bloom Beauty Lounge">
        <label for="ob-tagline">Tagline</label><input id="ob-tagline" name="tagline">
        <div class="grid cols2">
          <span><label for="ob-city">City</label><input id="ob-city" name="city"></span>
          <span><label for="ob-phone">Phone</label><input id="ob-phone" name="phone"></span>
          <span><label for="ob-cur">Currency</label><input id="ob-cur" name="currency" value="INR" maxlength="3"></span>
          <span><label>Brand color</label><input type="color" name="primary" value="#4f46e5"></span>
        </div>
        <label class="switch" style="margin-top:.7rem"><input type="checkbox" name="seedCatalog" checked> Seed starter catalog from template</label>
        <p><button class="btn primary" type="submit" style="width:100%;justify-content:center">Create store →</button></p>
      </form>`, true);
  },
  async createStore(ev) {
    ev.preventDefault(); const f = formData(ev.target);
    try {
      const { store } = await api('/api/stores', { method: 'POST', body: {
        type: f.type, name: f.name, tagline: f.tagline, city: f.city, phone: f.phone,
        currency: f.currency, seedCatalog: Boolean(f.seedCatalog),
        branding: { primary: f.primary } } });
      App.closeModal(); toast(`🎉 ${store.name} is live!`);
      await loadStores(); state.adminStoreId = store.id;
      localStorage.setItem('storeos_admin_store', store.id);
      state.adminTab = 'settings'; await loadAdminTab(); render();
    } catch (e) { failToast(e); }
    return false;
  },
};
window.App = App;
window.state = state;
App.init();
