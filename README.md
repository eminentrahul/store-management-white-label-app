# StoreOS — White-Label Store Management App

A full-fledged, multi-tenant web app to onboard and run **any small business** —
salon, restaurant, retail, bakery/café, clinic, gym, or generic services — from
one codebase. Each store is fully white-labelled: its own branding (colors
applied live), terminology ("Services" vs "Menu" vs "Products"), modules,
fulfilment modes, hours, tax and catalog.

**Zero dependencies.** Node.js ≥ 20 built-ins only — no `npm install`, no build
step. `npm start` and it runs.

## Quick start

```bash
npm start          # http://localhost:3000  (PORT env to change)
npm test           # integration tests (node --test)
```

Data persists to `data/db.json` (gitignored, seeded with demo data on first
run, atomic writes). Set `DATA_FILE` to relocate it.

## Demo logins

| Role | Email | Password |
|---|---|---|
| Platform admin | `admin@demo.local` | `Admin123!` |
| Store admin | `owner@demo.local` | `Owner123!` |
| Staff | `staff@demo.local` | `Staff123!` |
| Customer | `customer@demo.local` | `Customer123!` |

The login dialog also has one-click demo buttons. Seeded stores:
**Glow Studio Salon**, **Spice Route Kitchen** (restaurant), **FreshKart Daily**
(retail) — with catalogs, staff, coupons (`WELCOME10`, `FLAT100`), orders and
bookings.

## Two experiences, deliberately different

### Customer (light, branded storefront)
- Browse/search stores, filter by business type, favorite stores
- Branded store page (store colors, hours, contact), catalog search + category filters
- Cart → checkout with fulfilment choice, coupon validation, tax/delivery math
- Appointment / table booking with date, time slot and staff preference
- My Orders & My Bookings with live status history and cancel
- Loyalty balance and profile

### Admin (dark ops console)
- KPI overview (revenue, today, open orders, upcoming bookings, AOV, low stock) + 7-day sales chart
- Orders & bookings pipelines with status workflows (cancel restores stock/coupon)
- Catalog CRUD — categories and items with price, duration, stock, SKU, variants, add-ons, active flag
- Inventory with low-stock alerts and one-click stock adjustment
- Staff CRUD, Customers CRM (spend, order history, loyalty, notes), Coupons CRUD
- Reports — revenue by category, top items
- Store Settings — branding, terminology, module toggles, fulfilment modes, hours, tax, delivery rules
- Payments page — provider config status and a live endpoint test
- Store switcher + **Onboard new store** wizard (template-driven)

## White-label onboarding

Register as a *store owner* (or log in as admin) → **Onboard new store** →
pick a type. The template (`server/templates.js`) sets terminology, default
categories, fulfilment modes, module defaults, brand colors and a starter
catalog. After that, **everything is editable per store** in Store Settings —
rename the catalog, recolor the brand, toggle modules (orders, bookings,
inventory, staff, coupons, loyalty, tables), change hours/tax/currency.
Adding a new business type = adding one entry to `server/templates.js`.

## Payments — API ready, provider later

Checkout works end-to-end today with **pay at store** and **cash on delivery**.
The online payment connection is built but intentionally unwired:
`server/payments/` holds the adapter interface, and
`POST /api/payments/intent|webhook|/:id/refund` return a clear
`501 not_configured` until a provider is implemented — see
[docs/PAYMENTS.md](docs/PAYMENTS.md) for the exact Razorpay/Stripe plug-in
steps and `.env.example` for the env vars.

## Architecture

```
server/index.js        HTTP server + REST API + static hosting (no framework)
server/db.js           JSON file DB, atomic writes, seed-on-first-run
server/seed.js         Demo stores/users/orders/bookings
server/templates.js    Store-type templates (the white-label engine)
server/auth.js         scrypt password hashing, bearer session tokens
server/payments/       Payment adapter interface (future Razorpay/Stripe)
public/index.html      App shell
public/app.js          Vanilla-JS SPA (customer storefront + admin console)
public/styles.css      Responsive styling, CSS-variable branding
test/app.test.js       Integration tests (auth, templates, CRUD, orders,
                       bookings, coupons, payments stub)
docs/API.md            Full REST API reference
docs/PAYMENTS.md       Payment integration guide
```

**Data model** (collections in `data/db.json`): `users` (roles:
`platform_admin|store_admin|staff|customer`, loyalty, CRM notes), `stores`
(branding, terminology, modules, fulfilment, hours, settings), `categories`,
`items` (price/duration/stock/variants/add-ons), `staff`, `orders` (item
snapshots, totals, status history, payment fields), `bookings`, `coupons`,
`favorites`, `payments`, `sessions`. All money math is server-side; order
lines snapshot name/price so catalog edits never rewrite history.

**Auth & authorization:** scrypt-hashed passwords, bearer tokens, per-store
manager checks on every admin endpoint, customers can only see/cancel their
own orders and bookings.

## Deployment notes

- Any host that runs Node ≥ 20: `PORT=8080 npm start`. Put it behind HTTPS
  (reverse proxy) in production; tokens travel as bearer headers.
- The JSON DB suits a single instance / pilot. For scale, swap `server/db.js`
  for Postgres/SQLite behind the same `load()/save()` shape, or move
  collections to tables 1:1 — the API layer doesn't care.
- Back up `data/db.json`; it's the whole database.
- Set payment env vars only when implementing the adapter (never commit `.env`).

## Roadmap

- [ ] Razorpay/Stripe adapter implementation (interface already in place)
- [ ] Email/SMS notifications on order & booking status changes
- [ ] Image uploads for logo/catalog, custom domain per store
- [ ] Postgres storage, multi-instance sessions
- [ ] Staff logins with per-staff schedules, table map for restaurants
- [ ] Loyalty redemption at checkout, gift cards
