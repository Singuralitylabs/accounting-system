// Real StripeGateway backed by the Stripe SDK. Server-only: holds the secret key. No "use server",
// so nothing here is exposed as a Server Action.

import Stripe from "stripe";
import type { StripeGateway } from "./stripeEventProcessor";

let cachedClient: Stripe | null = null;

// Restricted key with read access only (docs/setup.md). The API version is the one the SDK pins.
export const getStripeClient = (): Stripe => {
  if (cachedClient) return cachedClient;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    throw new Error("STRIPE_SECRET_KEY が設定されていません。");
  }
  // One webhook makes several sequential calls; short timeouts keep a degraded Stripe API from
  // running past the route's maxDuration before the failure can be recorded.
  cachedClient = new Stripe(key, {
    maxNetworkRetries: 1,
    timeout: 5000,
  });
  return cachedClient;
};

// Live keys start with sk_live_ / rk_live_; anything else is test mode.
export const isLiveStripeKey = (key: string | undefined): boolean =>
  !!key && /^(sk|rk)_live_/.test(key);

const PI_EXPAND = ["latest_charge.balance_transaction"];

export const createStripeGateway = (
  stripe: Stripe = getStripeClient(),
): StripeGateway => ({
  retrieveCheckoutSession: (id) => stripe.checkout.sessions.retrieve(id),

  listCheckoutLineItems: (sessionId) =>
    stripe.checkout.sessions
      .listLineItems(sessionId, { limit: 100, expand: ["data.price.product"] })
      .autoPagingToArray({ limit: 10000 }),

  // Only a payment-mode session owns its PaymentIntent. The list also returns the subscription-mode
  // session whose first invoice was paid by this PaymentIntent; that payment belongs to the invoice.
  findCheckoutSessionIdByPaymentIntent: async (paymentIntentId) => {
    const sessions = await stripe.checkout.sessions
      .list({ payment_intent: paymentIntentId, limit: 100 })
      .autoPagingToArray({ limit: 1000 });
    return sessions.find((session) => session.mode === "payment")?.id ?? null;
  },

  retrieveInvoice: (id) => stripe.invoices.retrieve(id),

  listInvoiceLines: (invoiceId) =>
    stripe.invoices
      .listLineItems(invoiceId, { limit: 100 })
      .autoPagingToArray({ limit: 10000 }),

  listInvoicePaymentIntentIds: async (invoiceId) => {
    const payments = await stripe.invoicePayments
      .list({ invoice: invoiceId, status: "paid", limit: 100 })
      .autoPagingToArray({ limit: 10000 });
    // Default first; payments made outside PaymentIntents (charge / payment_record) are skipped.
    const ordered = [
      ...payments.filter((p) => p.is_default),
      ...payments.filter((p) => !p.is_default),
    ];
    return ordered
      .map((p) => p.payment.payment_intent)
      .filter((pi): pi is NonNullable<typeof pi> => !!pi)
      .map((pi) => (typeof pi === "string" ? pi : pi.id));
  },

  findInvoiceIdByPaymentIntent: async (paymentIntentId) => {
    const { data } = await stripe.invoicePayments.list({
      payment: { type: "payment_intent", payment_intent: paymentIntentId },
      limit: 1,
    });
    const invoice = data[0]?.invoice;
    return invoice
      ? ((typeof invoice === "string" ? invoice : invoice.id) ?? null)
      : null;
  },

  retrievePaymentIntent: (id) =>
    stripe.paymentIntents.retrieve(id, { expand: PI_EXPAND }),

  retrieveCharge: (id) => stripe.charges.retrieve(id),

  listRefundsForCharge: (chargeId) =>
    stripe.refunds
      .list({ charge: chargeId, limit: 100 })
      .autoPagingToArray({ limit: 10000 }),

  retrieveRefund: (id) => stripe.refunds.retrieve(id),

  retrieveDispute: (id) => stripe.disputes.retrieve(id),

  retrievePayout: (id) => stripe.payouts.retrieve(id),

  listPayoutTransactions: (payoutId) =>
    stripe.balanceTransactions
      .list({ payout: payoutId, limit: 100, expand: ["data.source"] })
      .autoPagingToArray({ limit: 10000 }),
});
