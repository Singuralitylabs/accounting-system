// Minimal Stripe object fixtures for the Stripe ingestion tests. Only the fields the mapping reads
// are filled; the cast keeps the fixtures short.
import type Stripe from "stripe";

// 2026-12-01 10:00:00 JST
export const PAID_AT = 1796086800;

export const charge = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "ch_1",
    object: "charge",
    status: "succeeded",
    created: PAID_AT,
    payment_intent: "pi_1",
    billing_details: { name: "請求先 太郎" },
    balance_transaction: { id: "txn_1", fee: 180 },
    ...overrides,
  }) as unknown as Stripe.Charge;

export const paymentIntent = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "pi_1",
    object: "payment_intent",
    status: "succeeded",
    currency: "jpy",
    amount_received: 5000,
    created: PAID_AT - 60,
    customer: "cus_1",
    description: null,
    livemode: false,
    latest_charge: charge(),
    ...overrides,
  }) as unknown as Stripe.PaymentIntent;

export const checkoutSession = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "cs_1",
    object: "checkout.session",
    mode: "payment",
    payment_status: "paid",
    currency: "jpy",
    amount_total: 5000,
    created: PAID_AT - 120,
    customer: null,
    customer_details: { name: "山田 花子", email: "x@example.com" },
    payment_intent: "pi_1",
    livemode: false,
    ...overrides,
  }) as unknown as Stripe.Checkout.Session;

export const checkoutLineItem = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "li_1",
    object: "item",
    description: "プログラミング体験会支援",
    quantity: 1,
    amount_total: 5000,
    price: { id: "price_1", product: { id: "prod_1", name: "商品名" } },
    ...overrides,
  }) as unknown as Stripe.LineItem;

export const invoice = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "in_1",
    object: "invoice",
    status: "paid",
    currency: "jpy",
    amount_paid: 3000,
    created: PAID_AT - 3600,
    customer: "cus_2",
    customer_name: "鈴木 一郎",
    livemode: false,
    status_transitions: { paid_at: PAID_AT },
    parent: {
      type: "subscription_details",
      subscription_details: { subscription: "sub_1" },
    },
    ...overrides,
  }) as unknown as Stripe.Invoice;

export const invoiceLine = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "il_1",
    object: "line_item",
    description: "月額会員",
    quantity: 1,
    amount: 3000,
    pricing: {
      type: "price_details",
      price_details: { price: "price_2", product: "prod_2" },
    },
    ...overrides,
  }) as unknown as Stripe.InvoiceLineItem;

export const refund = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "re_1",
    object: "refund",
    amount: 1000,
    currency: "jpy",
    status: "succeeded",
    reason: "requested_by_customer",
    created: PAID_AT + 86400,
    charge: "ch_1",
    payment_intent: "pi_1",
    ...overrides,
  }) as unknown as Stripe.Refund;

export const dispute = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "dp_1",
    object: "dispute",
    amount: 5000,
    currency: "jpy",
    status: "needs_response",
    reason: "fraudulent",
    created: PAID_AT + 172800,
    charge: "ch_1",
    payment_intent: "pi_1",
    livemode: false,
    ...overrides,
  }) as unknown as Stripe.Dispute;

// 2027-01-01 09:00:00 JST
export const PAYOUT_ARRIVAL = 1798761600;

export const payout = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "po_1",
    object: "payout",
    amount: 4320,
    currency: "jpy",
    status: "paid",
    automatic: true,
    reconciliation_status: "completed",
    arrival_date: PAYOUT_ARRIVAL,
    created: PAYOUT_ARRIVAL - 86400,
    failure_message: null,
    balance_transaction: "txn_po",
    livemode: false,
    ...overrides,
  }) as unknown as Stripe.Payout;

export const balanceTransaction = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "txn_1",
    object: "balance_transaction",
    type: "charge",
    reporting_category: "charge",
    amount: 5000,
    fee: 180,
    net: 4820,
    currency: "jpy",
    description: null,
    created: PAID_AT,
    source: { id: "ch_1", object: "charge", payment_intent: "pi_1" },
    ...overrides,
  }) as unknown as Stripe.BalanceTransaction;

// A charge, a refund of it and an adjustment; the payout's own transaction is listed too, as Stripe does.
export const payoutTransactions = () => [
  balanceTransaction(),
  balanceTransaction({
    id: "txn_re",
    type: "refund",
    reporting_category: "refund",
    amount: -400,
    fee: 0,
    net: -400,
    source: {
      id: "re_1",
      object: "refund",
      charge: "ch_1",
      payment_intent: "pi_1",
    },
  }),
  balanceTransaction({
    id: "txn_adj",
    type: "adjustment",
    reporting_category: "other_adjustment",
    amount: -100,
    fee: 0,
    net: -100,
    description: "調整",
    source: { id: "adj_1", object: "adjustment" },
  }),
  balanceTransaction({
    id: "txn_po",
    type: "payout",
    reporting_category: "payout",
    amount: -4320,
    fee: 0,
    net: -4320,
    source: "po_1",
  }),
];
