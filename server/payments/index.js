'use strict';
/**
 * Payment adapter interface — READY FOR FUTURE DEVELOPMENT.
 *
 * Today: offline methods (pay at store / cash on delivery) complete checkout
 * end-to-end. Online providers are intentionally NOT wired yet: calling the
 * intent/webhook/refund endpoints returns 501 { code: "not_configured" }
 * with setup guidance, instead of pretending to charge anyone.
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
async function createIntent(/* { amount, currency, orderId, customer } */) { return notConfigured('createIntent'); }
async function handleWebhook(/* { headers, rawBody } */) { return notConfigured('handleWebhook'); }
async function refund(/* { paymentId, amount } */) { return notConfigured('refund'); }
module.exports = { config, createIntent, handleWebhook, refund };
