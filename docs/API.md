# REST API

Base: same origin as the web app. JSON in/out. Errors are always
`{ "error": { "code": "...", "message": "..." } }`.
Auth: `Authorization: Bearer <token>` from login/register. Sessions expire
(`SESSION_TTL_DAYS`, default 7) and are invalidated on logout. Login is
rate-limited (10 failures per account+IP / 15 min lockout → `429`).
Roles: `platform_admin`, `store_admin`, `staff`, `customer`.
Authorization is per store: store owners/admin members **manage** (settings,
catalog/staff/coupon writes, payments, CRM edits); staff members **operate**
(orders/bookings, overview, inventory, customer viewing); customers only
ever see their own orders/bookings/favorites. Cross-store access → `403`.
Public (unauthenticated) store/catalog/staff responses are projections with
no owner ID, payment config, contact email, staff email/phone, or SKUs.
Request bodies must be JSON objects ≤ 256 KB (`400`/`413` otherwise).

## Meta
- `GET /api/health` — liveness + store count
- `GET /api/templates` — store-type templates (salon, restaurant, retail, bakery_cafe, clinic, gym, generic)

## Auth
- `POST /api/auth/register` `{name,email,password,role?}` — role: `customer` (default) or `store_admin`; password ≥10 chars with a letter and a number
- `POST /api/auth/login` `{email,password}` → `{token,user}`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `PATCH /api/profile` `{name,phone}`

## Stores (white-label tenants)
- `GET /api/stores?q=&type=` — public, active stores
- `GET /api/stores?mine=1` — stores you manage (all, for platform admin)
- `POST /api/stores` `{name,type,tagline?,city?,phone?,currency?,branding?,seedCatalog?}` — store/platform admin; copies template terminology, modules, fulfilment, categories and starter catalog
- `GET /api/stores/:id`
- `PATCH /api/stores/:id` — any of `name,tagline,type,currency,taxRate,active,branding{primary,accent,logoInitials},terminology{},modules{},fulfilment[],contact{},hours{},settings{deliveryFee,freeDeliveryAbove,minOrder,bookingSlotMins,tables},payment{}`
- `DELETE /api/stores/:id` — platform admin only

## Catalog & inventory
- `GET /api/stores/:id/catalog` (`?all=1` for managers, includes hidden)
- `POST /api/stores/:id/categories` · `PATCH|DELETE /api/categories/:id`
- `POST /api/stores/:id/items` `{name,price,categoryId,description,durationMins,stock,sku,icon,variants[],addons[{name,price}],active}`
- `PATCH|DELETE /api/items/:id`
- `POST /api/items/:id/adjust-stock` `{delta}` or `{set}`

## Staff
- `GET /api/stores/:id/staff` · `POST /api/stores/:id/staff`
- `PATCH|DELETE /api/staff/:id`

## Coupons
- `POST /api/coupons/validate` `{storeId,code,subtotal}` → `{discount}`
- `GET|POST /api/stores/:id/coupons` (store manager; percent ≤ 100, optional `perCustomerLimit`) · `PATCH|DELETE /api/coupons/:id`

## Orders
- `POST /api/orders` `{storeId,items:[{itemId,qty,addons?}],fulfilment,paymentMethod,couponCode?,customerName,customerPhone,address,notes}`
  — server prices everything, checks stock, applies coupon/tax/delivery, decrements stock, awards loyalty
- `GET /api/orders?mine=1` · `GET /api/orders?storeId=` (admin) · `GET /api/orders/:id`
- `PATCH /api/orders/:id/status` `{status}` — transitions only: `pending→confirmed→preparing→ready→completed`, any non-terminal → `cancelled` (restores stock/coupon/loyalty); skipping or leaving a terminal state → `409`
- `POST /api/orders/:id/cancel` — owning customer (while `pending`/`confirmed`) or store team

## Bookings
- `POST /api/bookings` `{storeId,itemId?,staffId?,date,time,guests,customerName,customerPhone,notes}` — rejects staff double-booking
- `GET /api/bookings?mine=1` · `GET /api/bookings?storeId=` (admin)
- `PATCH /api/bookings/:id/status` — transitions only: `pending→confirmed→completed|cancelled|no_show`; skipping/terminal → `409`
- `POST /api/bookings/:id/cancel`

## Favorites & admin
- `GET /api/favorites` · `POST /api/favorites` `{storeId,itemId?}` (toggles)
- `GET /api/admin/overview?storeId=` — KPIs, 7-day sales, revenue by category, top items, orders by status (also used for Reports)
- `GET /api/admin/customers?storeId=` — CRM list with order count, spend, loyalty, notes
- `PATCH /api/admin/customers/:id` `{notes,loyaltyPoints|loyaltyDelta}` — manager of a store the customer has ordered/booked with, or platform admin

## Payments (adapter ready — see PAYMENTS.md)
- `GET /api/payments/config` — provider/mode/currency only, never secrets
- `POST /api/payments/intent` — offline methods recorded (201; standalone records are store-team only, customers use checkout; `amount` must match the named order); online → `501 not_configured` until a provider is wired
- `POST /api/payments/webhook` — fails closed: rejected without `PAYMENT_WEBHOOK_SECRET`; with one, HMAC-SHA256 signature over the raw body must verify (`x-payment-signature`/`x-razorpay-signature`, or Stripe-style `stripe-signature` within 5 min), then `501` until an adapter is implemented
- `POST /api/payments/:id/refund` — manager of the payment's store only, amount ≤ payment amount, 501 until implemented
- `GET /api/payments?storeId=` — payment records + config (store manager)
