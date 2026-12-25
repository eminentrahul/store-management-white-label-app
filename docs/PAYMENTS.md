# Payment Integration Guide (future development)

Online payments are **intentionally not wired yet**. The connection points are
built so a provider can be plugged in without touching orders, checkout UI
logic, or the data model:

| Piece | Where | Today |
|---|---|---|
| Adapter interface | `server/payments/index.js` | `createIntent` / `handleWebhook` / `refund` return `501 not_configured` |
| Create intent | `POST /api/payments/intent` | Online → 501; `pay_at_store` / `cash_on_delivery` → recorded, 201 |
| Webhook | `POST /api/payments/webhook` | Fails closed: rejected without `PAYMENT_WEBHOOK_SECRET`; HMAC signature verified timing-safely when set, then 501 until an adapter acts on it |
| Refund | `POST /api/payments/:id/refund` | 501 (manager of the payment's store only) |
| Config | `GET /api/payments/config` | Reports provider/mode/currency from env, `onlineEnabled: false` |
| Order fields | `paymentMethod`, `paymentStatus`, `paymentId` | Already tracked end-to-end |
| Admin UI | Payments tab | Shows config status + a live "test intent" button |
| Checkout UI | `public/app.js` | "Pay online" option present but disabled |

## To plug in Razorpay later

1. Copy `.env.example` to `.env` (or set host env vars):
   `PAYMENT_PROVIDER=razorpay`, `PAYMENT_API_KEY=<key_id>`,
   `PAYMENT_API_SECRET=<key_secret>`, `PAYMENT_WEBHOOK_SECRET=<secret>`,
   `PAYMENT_CURRENCY=INR`, `PAYMENT_MODE=test`.
2. In `server/payments/index.js`, implement:
   - `createIntent({ amount, currency, orderId, customer })` → create a
     Razorpay Order (`POST https://api.razorpay.com/v1/orders`, amount in
     paise), return `{ status: 201, body: { payment, providerOrderId, keyId } }`.
   - `handleWebhook({ headers, rawBody, body })` → signature verification
     is already implemented (`verifyWebhookSignature`: `x-razorpay-signature`
     HMAC-SHA256 over the raw body, timing-safe; Stripe-style too). After it
     passes, update the matching order's `paymentStatus` to `paid`/`failed`,
     deduplicating by provider event ID.
   - `refund({ paymentId, amount })` → `POST /v1/payments/:id/refund`.
3. Set `onlineEnabled: true` in `config()` once implemented.
4. In `public/app.js` checkout, enable the "Pay online" radio and open
   Razorpay Checkout with the returned `providerOrderId`/`keyId`.
5. Test in `PAYMENT_MODE=test` with Razorpay test keys before going live.

## To plug in Stripe later

Same steps with `PAYMENT_PROVIDER=stripe`: `createIntent` creates a
PaymentIntent, the webhook verifies `stripe-signature`, refund calls the
Refunds API, and the frontend confirms with Stripe.js / Elements.

**Security notes:** never commit real keys (`.env` is gitignored), never put
keys in store settings (the API strips them), always verify webhook
signatures (already enforced, fail-closed), derive charge amounts from the
server-side order total — never from the client — and treat the webhook,
not the browser redirect, as the source of truth for "paid".
