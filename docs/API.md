# REST API

Base: same origin as the web app. JSON in/out. Errors are always
`{ "error": { "code": "...", "message": "..." } }`.
Auth: `Authorization: Bearer <token>` from login/register.
Roles: `platform_admin`, `store_admin`, `staff`, `customer`.

## Meta
- `GET /api/health` — liveness + store count
- `GET /api/templates` — store-type templates (salon, restaurant, retail, bakery_cafe, clinic, gym, generic)

## Auth
- `POST /api/auth/register` `{name,email,password,role?}` — role: `customer` (default) or `store_admin`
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
- `GET|POST /api/stores/:id/coupons` (admin) · `PATCH|DELETE /api/coupons/:id`

## Orders
- `POST /api/orders` `{storeId,items:[{itemId,qty,addons?}],fulfilment,paymentMethod,couponCode?,customerName,customerPhone,address,notes}`
  — server prices everything, checks stock, applies coupon/tax/delivery, decrements stock, awards loyalty
- `GET /api/orders?mine=1` · `GET /api/orders?storeId=` (admin) · `GET /api/orders/:id`
- `PATCH /api/orders/:id/status` `{status}` — `pending→confirmed→preparing→ready→completed`, or `cancelled` (restores stock/coupon)
- `POST /api/orders/:id/cancel` — customer or store admin

## Bookings
- `POST /api/bookings` `{storeId,itemId?,staffId?,date,time,guests,customerName,customerPhone,notes}` — rejects staff double-booking
- `GET /api/bookings?mine=1` · `GET /api/bookings?storeId=` (admin)
- `PATCH /api/bookings/:id/status` — `pending|confirmed|completed|cancelled|no_show`
- `POST /api/bookings/:id/cancel`

## Favorites & admin
- `GET /api/favorites` · `POST /api/favorites` `{storeId,itemId?}` (toggles)
- `GET /api/admin/overview?storeId=` — KPIs, 7-day sales, revenue by category, top items, orders by status (also used for Reports)
- `GET /api/admin/customers?storeId=` — CRM list with order count, spend, loyalty, notes
- `PATCH /api/admin/customers/:id` `{notes,loyaltyPoints|loyaltyDelta}`

## Payments (adapter ready — see PAYMENTS.md)
- `GET /api/payments/config`
- `POST /api/payments/intent` — offline methods recorded (201); online → `501 not_configured` until a provider is wired
- `POST /api/payments/webhook` — 501 until implemented
- `POST /api/payments/:id/refund` — admin, 501 until implemented
- `GET /api/payments?storeId=` — payment records + config (admin)
