// Pure conversion of Stripe objects into stripe_* table rows. No Stripe / Supabase calls here so the
// mapping is unit-testable (tests/utils/stripePaymentMapping.test.ts).
// Objects are always re-fetched with the SDK's pinned API version, never taken from the webhook
// payload, whose shape follows the endpoint's API version setting instead.

import type Stripe from "stripe";

export const SUPPORTED_CURRENCY = "jpy";

export type StripePaymentSourceType =
  | "checkout_session"
  | "invoice"
  | "payment_intent";
export type StripePaymentKind = "one_time" | "subscription";

export type StripePaymentRow = {
  source_type: StripePaymentSourceType;
  source_id: string;
  kind: StripePaymentKind;
  payment_intent_id: string | null;
  charge_id: string | null;
  subscription_id: string | null;
  customer_id: string | null;
  customer_name: string | null;
  amount: number;
  fee: number | null;
  // Tax computed by Stripe; null = none (the list then assumes 10% tax-inclusive).
  tax: number | null;
  currency: string;
  paid_at: string; // ISO 8601
  livemode: boolean;
};

export type StripePaymentItemRow = {
  product_id: string | null;
  price_id: string | null;
  name: string;
  quantity: number | null;
  amount: number;
};

export type StripePaymentRecord = {
  payment: StripePaymentRow;
  items: StripePaymentItemRow[];
};

export type StripeRefundRow = {
  id: string;
  amount: number;
  status: string;
  reason: string | null;
  refunded_at: string;
  livemode: boolean;
};

export type StripeDisputeRow = {
  id: string;
  amount: number;
  status: string;
  reason: string | null;
  disputed_at: string;
  livemode: boolean;
};

// Thrown for a payment we deliberately do not ingest (non-JPY). Retrying cannot fix it, so the
// webhook records the event as failed and answers 2xx instead of letting Stripe retry for days.
export class StripeUnsupportedPaymentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripeUnsupportedPaymentError";
  }
}

type Expandable = string | { id: string } | null | undefined;

export const expandableId = (value: Expandable): string | null =>
  value == null ? null : typeof value === "string" ? value : value.id;

export const unixToIso = (seconds: number): string =>
  new Date(seconds * 1000).toISOString();

export const assertSupportedCurrency = (
  currency: string | null | undefined,
  label: string,
) => {
  if (currency?.toLowerCase() !== SUPPORTED_CURRENCY) {
    throw new StripeUnsupportedPaymentError(
      `${label} の通貨 ${currency ?? "(不明)"} は取り込み対象外です（JPY のみ対応）。`,
    );
  }
};

// Fee is known only once the charge has an expanded balance transaction; null means "not yet",
// which the upsert keeps distinct from 0.
export const chargeFee = (charge: Stripe.Charge | null): number | null => {
  const bt = charge?.balance_transaction;
  if (!bt || typeof bt === "string") return null;
  return bt.fee;
};

const chargeCustomerName = (charge: Stripe.Charge | null): string | null =>
  charge?.billing_details?.name || null;

const productIdOfPrice = (price: Stripe.Price | null): string | null =>
  price ? expandableId(price.product as Expandable) : null;

const productNameOfPrice = (price: Stripe.Price | null): string | null => {
  const product = price?.product;
  if (!product || typeof product === "string") return null;
  return "name" in product && typeof product.name === "string"
    ? product.name
    : null;
};

// Tax is stored only when Stripe actually computed it; otherwise null, and the list assumes 10%
// tax-inclusive. Checkout: Stripe Tax enabled (a computed 0 stays 0) or a positive tax. A manual 0%
// tax rate without Stripe Tax cannot be told apart from "no tax rate" without expanding
// total_details.breakdown (which needs another key permission), so it falls back to 10%.
export const checkoutSessionTax = (
  session: Stripe.Checkout.Session,
): number | null => {
  const amountTax = session.total_details?.amount_tax ?? 0;
  return session.automatic_tax?.enabled || amountTax > 0 ? amountTax : null;
};

// Invoice: any tax entry (a computed 0 stays 0). The tax describes the invoice total, so it is used
// only when the stored Stripe-paid amount is that total; an invoice partly paid outside Stripe or by
// customer credit balance falls back to the 10% assumption.
export const invoiceTax = (
  invoice: Stripe.Invoice,
  storedAmount: number,
): number | null => {
  const taxes = invoice.total_taxes ?? [];
  if (taxes.length === 0 || storedAmount !== invoice.total) return null;
  return taxes.reduce((sum, tax) => sum + tax.amount, 0);
};

export const checkoutLineItemsToRows = (
  lineItems: Stripe.LineItem[],
): StripePaymentItemRow[] =>
  lineItems.map((item) => ({
    product_id: productIdOfPrice(item.price),
    price_id: item.price?.id ?? null,
    name: item.description || productNameOfPrice(item.price) || "",
    quantity: item.quantity,
    amount: item.amount_total,
  }));

// Invoice line `amount` is before discounts and exclusive tax, so the lines need not sum to the
// payment amount (Checkout line items use the final `amount_total`).
export const invoiceLinesToRows = (
  lines: Stripe.InvoiceLineItem[],
): StripePaymentItemRow[] =>
  lines.map((line) => {
    const details = line.pricing?.price_details;
    return {
      product_id: details?.product ?? null,
      price_id: details ? expandableId(details.price) : null,
      name: line.description ?? "",
      quantity: line.quantity,
      amount: line.amount,
    };
  });

export type SkipReason = { skip: string };

export const checkoutSessionToRecord = (
  session: Stripe.Checkout.Session,
  lineItems: Stripe.LineItem[],
  charge: Stripe.Charge | null,
): StripePaymentRecord | SkipReason => {
  if (session.mode !== "payment") {
    // Subscription checkouts are ingested from invoice.paid.
    return { skip: `Checkout Session の mode が ${session.mode} のため対象外` };
  }
  if (session.payment_status !== "paid") {
    // Delayed methods complete later via checkout.session.async_payment_succeeded.
    return { skip: `支払い未完了（${session.payment_status}）` };
  }
  assertSupportedCurrency(session.currency, `Checkout Session ${session.id}`);
  return {
    payment: {
      source_type: "checkout_session",
      source_id: session.id,
      kind: "one_time",
      payment_intent_id: expandableId(session.payment_intent),
      charge_id: charge?.id ?? null,
      subscription_id: null,
      customer_id: expandableId(session.customer as Expandable),
      customer_name:
        session.customer_details?.name || chargeCustomerName(charge),
      amount: session.amount_total ?? 0,
      fee: chargeFee(charge),
      tax: checkoutSessionTax(session),
      currency: SUPPORTED_CURRENCY,
      paid_at: unixToIso(charge?.created ?? session.created),
      livemode: session.livemode,
    },
    items: checkoutLineItemsToRows(lineItems),
  };
};

export const invoiceSubscriptionId = (invoice: Stripe.Invoice): string | null =>
  expandableId(invoice.parent?.subscription_details?.subscription);

export type InvoiceStripePayment = {
  paymentIntentId: string;
  charge: Stripe.Charge | null;
};

// Fee summed over every Stripe payment of the invoice; unknown if any one of them is unknown.
const totalFee = (charges: (Stripe.Charge | null)[]): number | null => {
  let total = 0;
  for (const c of charges) {
    const fee = chargeFee(c);
    if (fee === null) return null;
    total += fee;
  }
  return total;
};

// `payments` are the invoice's paid Stripe payments, default first (an invoice may be paid in
// several parts). Amounts paid outside Stripe (marked paid out of band) are excluded: no money went
// through Stripe, so they are not Stripe payments.
export const invoiceToRecord = (
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  payments: InvoiceStripePayment[],
): StripePaymentRecord | SkipReason => {
  if (invoice.status !== "paid") {
    return { skip: `請求書のステータスが ${invoice.status} のため対象外` };
  }
  const amount = invoice.amount_paid - (invoice.amount_paid_off_stripe ?? 0);
  if (amount <= 0) {
    // Trials / 100% coupons / paid entirely outside Stripe.
    return { skip: "Stripe での支払額が 0 円の請求書" };
  }
  assertSupportedCurrency(invoice.currency, `Invoice ${invoice.id}`);
  const subscriptionId = invoiceSubscriptionId(invoice);
  const first = payments[0] ?? null;
  const paidAt =
    invoice.status_transitions.paid_at ??
    first?.charge?.created ??
    invoice.created;
  const fee =
    payments.length > 0 ? totalFee(payments.map((p) => p.charge)) : null;
  return {
    payment: {
      source_type: "invoice",
      source_id: invoice.id,
      kind: subscriptionId ? "subscription" : "one_time",
      payment_intent_id: first?.paymentIntentId ?? null,
      charge_id: first?.charge?.id ?? null,
      subscription_id: subscriptionId,
      customer_id: expandableId(invoice.customer as Expandable),
      customer_name:
        invoice.customer_name || chargeCustomerName(first?.charge ?? null),
      amount,
      fee,
      tax: invoiceTax(invoice, amount),
      currency: SUPPORTED_CURRENCY,
      paid_at: unixToIso(paidAt),
      livemode: invoice.livemode,
    },
    items: invoiceLinesToRows(lines),
  };
};

// Fallback for a PaymentIntent tied to neither a Checkout Session nor an invoice. It has no line
// items; the description (if any) becomes the single item name.
export const paymentIntentToRecord = (
  paymentIntent: Stripe.PaymentIntent,
  charge: Stripe.Charge | null,
): StripePaymentRecord | SkipReason => {
  if (paymentIntent.status !== "succeeded") {
    return { skip: `PaymentIntent のステータスが ${paymentIntent.status}` };
  }
  assertSupportedCurrency(
    paymentIntent.currency,
    `PaymentIntent ${paymentIntent.id}`,
  );
  const description = paymentIntent.description?.trim();
  return {
    payment: {
      source_type: "payment_intent",
      source_id: paymentIntent.id,
      kind: "one_time",
      payment_intent_id: paymentIntent.id,
      charge_id: charge?.id ?? null,
      subscription_id: null,
      customer_id: expandableId(paymentIntent.customer as Expandable),
      customer_name: chargeCustomerName(charge),
      amount: paymentIntent.amount_received,
      fee: chargeFee(charge),
      tax: null,
      currency: SUPPORTED_CURRENCY,
      paid_at: unixToIso(charge?.created ?? paymentIntent.created),
      livemode: paymentIntent.livemode,
    },
    items: description
      ? [
          {
            product_id: null,
            price_id: null,
            name: description,
            quantity: null,
            amount: paymentIntent.amount_received,
          },
        ]
      : [],
  };
};

// Refund objects carry no livemode; the caller passes the event's (or API key's) mode.
export const refundToRow = (
  refund: Stripe.Refund,
  livemode: boolean,
): StripeRefundRow => {
  assertSupportedCurrency(refund.currency, `Refund ${refund.id}`);
  return {
    id: refund.id,
    amount: refund.amount,
    status: refund.status ?? "unknown",
    reason: refund.reason ?? null,
    refunded_at: unixToIso(refund.created),
    livemode,
  };
};

export const disputeToRow = (dispute: Stripe.Dispute): StripeDisputeRow => {
  assertSupportedCurrency(dispute.currency, `Dispute ${dispute.id}`);
  return {
    id: dispute.id,
    amount: dispute.amount,
    status: dispute.status,
    reason: dispute.reason ?? null,
    disputed_at: unixToIso(dispute.created),
    livemode: dispute.livemode,
  };
};

export const isSkip = (
  value: StripePaymentRecord | SkipReason,
): value is SkipReason => "skip" in value;
