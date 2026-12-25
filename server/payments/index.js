'use strict';
const crypto = require('node:crypto');
/**
 * Payment adapter interface — READY FOR FUTURE DEVELOPMENT.
 *
 * Today: offline methods (pay at store / cash on delivery) complete checkout
 * end-to-end. Online providers are intentionally NOT wired yet: calling the
 * intent/refund endpoints returns 501 { code: "not_configured" } with setup
 * guidance, instead of pretending to charge anyone.
 *
 * The webhook FAILS CLOSED: with no PAYMENT_WEBHOOK_SECRET configured every
 * delivery is rejected; with a secret set, the HMAC signature over the raw
 * request body must verify (timing-safe) before anything else happens, and
 * even a validly signed delivery only gets 501 until a provider adapter is
 * implemented — it can never mark an order paid today.
 *
 * Accepted signature schemes (raw body, hex HMAC-SHA256):
 *   - `x-payment-signature` / `x-razorpay-signature`: HMAC(secret, rawBody)
 *   - `stripe-signature`: `t=<unix>,v1=<HMAC(secret, "<t>.<rawBody>")>`
 *     with a 5-minute timestamp tolerance (replay protection).
 *
 * To plug in Razorpay or Stripe later (see docs/PAYMENTS.md):
 *   1. Set PAYMENT_PROVIDER / PAYMENT_API_KEY / PAYMENT_API_SECRET /
 *      PAYMENT_WEBHOOK_SECRET in .env (see .env.example).
 *   2. Implement createIntent / handleWebhook / refund below for that
 *      provider (create order/intent, verify webhook signature, refund).
 *   3. Flip `onlineEnabled` handling in the checkout UI (public/app.js).
 * Nothing else in the app needs to change: orders already carry
 * paymentMethod / paymentStatus / paymentId.
 */
function config() {
  const provider = (process.env.PAYMENT_PROVIDER || '').trim().toLowerCase();
  const hasKey = Boolean(process.env.PAYMENT_API_KEY);
  // Public-safe by construction: provider/mode/currency only, never keys,
  // secrets, or whether a webhook secret exists.
  return {
    provider: provider || null,
    mode: process.env.PAYMENT_MODE || 'test',
    currency: process.env.PAYMENT_CURRENCY || 'INR',
    configured: Boolean(provider && provider !== 'none' && hasKey),
    onlineEnabled: false, // becomes true once an adapter below is implemented
    offlineMethods: ['pay_at_store', 'cash_on_delivery'],
    plannedProviders: ['razorpay', 'stripe'],
  };
}
function notConfigured(action) {
  const c = config();
  return {
    status: 501,
    body: {
      error: {
        code: 'not_configured',
        message: `Online payments are not wired yet (${action}). ` +
          (c.provider
            ? `Provider "${c.provider}" is named in env but its adapter in server/payments/index.js is not implemented.`
            : 'Set PAYMENT_PROVIDER and keys (see .env.example) and implement the adapter in server/payments/index.js.'),
        docs: 'docs/PAYMENTS.md',
        offlineMethods: c.offlineMethods,
      },
    },
  };
}
const hmacHex = (secret, payload) => crypto.createHmac('sha256', secret).update(payload).digest('hex');
function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a.toLowerCase(), 'utf8');
  const bb = Buffer.from(b.toLowerCase(), 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
/** Returns true only for a correctly signed delivery. Exported for tests. */
function verifyWebhookSignature(headers, rawBody) {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET || '';
  if (!secret || typeof rawBody !== 'string') return false;
  const simple = headers['x-payment-signature'] || headers['x-razorpay-signature'];
  if (simple) return timingSafeHexEqual(String(simple).trim(), hmacHex(secret, rawBody));
  const stripe = headers['stripe-signature'];
  if (stripe) {
    const parts = Object.fromEntries(String(stripe).split(',').map(kv => {
      const i = kv.indexOf('='); return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
    }));
    const ts = Number(parts.t);
    if (!parts.v1 || !Number.isFinite(ts)) return false;
    if (Math.abs(Date.now() / 1000 - ts) > 300) return false; // replay window
    return timingSafeHexEqual(parts.v1, hmacHex(secret, `${parts.t}.${rawBody}`));
  }
  return false;
}
async function createIntent(/* { amount, currency, orderId, customer } */) { return notConfigured('createIntent'); }
async function handleWebhook({ headers = {}, rawBody = '' } = {}) {
  if (!process.env.PAYMENT_WEBHOOK_SECRET) {
    // Fail closed: an unconfigured webhook accepts nothing.
    return { status: 501, body: { error: { code: 'not_configured',
      message: 'Payment webhook is not configured; deliveries are rejected. Set PAYMENT_WEBHOOK_SECRET and implement the adapter (docs/PAYMENTS.md).' } } };
  }
  if (!verifyWebhookSignature(headers, rawBody)) {
    return { status: 401, body: { error: { code: 'invalid_signature', message: 'Webhook signature verification failed' } } };
  }
  // Signature is valid, but no provider adapter exists yet to act on it.
  return notConfigured('handleWebhook');
}
async function refund(/* { paymentId, amount } */) { return notConfigured('refund'); }
module.exports = { config, createIntent, handleWebhook, refund, verifyWebhookSignature };
