// Turns a verified Stripe event into stripe_* rows. Stripe and the database are injected (StripeGateway /
// StripePaymentRepository) so the flow is unit-testable; the webhook route and the backfill script
// pass the real implementations.
//
// Invariants:
// - Idempotent: every write is an upsert keyed by a Stripe id, so redelivered or reordered events
//   converge to the same rows.
// - One payment is stored once, under the object that owns its PaymentIntent: a payment-mode Checkout
//   Session first (a Checkout with invoice creation also produces a paid invoice; a subscription-mode
//   session is not an owner, its payments are invoices), else an invoice, else the
//   bare PaymentIntent. Every entry point resolves the owner the same way, so payment_intent.succeeded,
//   invoice.paid and checkout.session.completed for one payment all land on the same row.

import type Stripe from "stripe";
import {
  checkoutSessionToRecord,
  disputeToRow,
  expandableId,
  invoiceToRecord,
  isSkip,
  paymentIntentToRecord,
  refundToRow,
  type SkipReason,
  type StripeDisputeRow,
  type StripePaymentRecord,
  type StripeRefundRow,
} from "./stripePaymentMapping";
import {
  canListPayoutTransactions,
  payoutToRow,
  payoutTransactionsToRows,
  type StripePayoutRecord,
} from "./stripePayoutMapping";

export type StripeGateway = {
  retrieveCheckoutSession(id: string): Promise<Stripe.Checkout.Session>;
  listCheckoutLineItems(sessionId: string): Promise<Stripe.LineItem[]>;
  findCheckoutSessionIdByPaymentIntent(
    paymentIntentId: string,
  ): Promise<string | null>;
  retrieveInvoice(id: string): Promise<Stripe.Invoice>;
  listInvoiceLines(invoiceId: string): Promise<Stripe.InvoiceLineItem[]>;
  // PaymentIntents of the invoice's paid payments, the default payment first.
  listInvoicePaymentIntentIds(invoiceId: string): Promise<string[]>;
  findInvoiceIdByPaymentIntent(paymentIntentId: string): Promise<string | null>;
  // PaymentIntent with latest_charge.balance_transaction expanded.
  retrievePaymentIntent(id: string): Promise<Stripe.PaymentIntent>;
  retrieveCharge(id: string): Promise<Stripe.Charge>;
  listRefundsForCharge(chargeId: string): Promise<Stripe.Refund[]>;
  retrieveRefund(id: string): Promise<Stripe.Refund>;
  retrieveDispute(id: string): Promise<Stripe.Dispute>;
  retrievePayout(id: string): Promise<Stripe.Payout>;
  // Balance transactions settled by an automatic payout (`source` not expanded).
  listPayoutTransactions(
    payoutId: string,
  ): Promise<Stripe.BalanceTransaction[]>;
};

export type StripePaymentRepository = {
  upsertPayment(record: StripePaymentRecord): Promise<number>;
  findPaymentId(ids: {
    chargeId: string | null;
    paymentIntentId: string | null;
  }): Promise<number | null>;
  upsertRefund(paymentId: number, row: StripeRefundRow): Promise<void>;
  upsertDispute(paymentId: number, row: StripeDisputeRow): Promise<void>;
  upsertPayout(record: StripePayoutRecord): Promise<void>;
};

export type ProcessResult =
  | { status: "processed"; message?: string; paymentId?: number }
  | { status: "ignored"; message: string };

type Deps = { stripe: StripeGateway; repo: StripePaymentRepository };

// The webhook answers 2xx for these two: a redelivery cannot change the outcome.
export class StripePaymentNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripePaymentNotFoundError";
  }
}

// One PaymentIntent resolved to two owners (unique payment_intent_id violated); needs a manual look.
export class StripeDuplicatePaymentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripeDuplicatePaymentError";
  }
}

const latestCharge = (
  paymentIntent: Stripe.PaymentIntent | null,
): Stripe.Charge | null => {
  const charge = paymentIntent?.latest_charge;
  return charge && typeof charge !== "string" ? charge : null;
};

const storeRecord = async (
  deps: Deps,
  record: StripePaymentRecord | SkipReason,
): Promise<ProcessResult> => {
  if (isSkip(record)) return { status: "ignored", message: record.skip };
  const paymentId = await deps.repo.upsertPayment(record);
  return { status: "processed", paymentId };
};

export const ingestCheckoutSession = async (
  deps: Deps,
  sessionId: string,
): Promise<ProcessResult> => {
  const session = await deps.stripe.retrieveCheckoutSession(sessionId);
  const paymentIntentId = expandableId(session.payment_intent);
  const [lineItems, paymentIntent] = await Promise.all([
    deps.stripe.listCheckoutLineItems(session.id),
    paymentIntentId
      ? deps.stripe.retrievePaymentIntent(paymentIntentId)
      : Promise.resolve(null),
  ]);
  return storeRecord(
    deps,
    checkoutSessionToRecord(session, lineItems, latestCharge(paymentIntent)),
  );
};

// `checkedPaymentIntentId`: a PaymentIntent the caller already found to have no Checkout Session.
export const ingestInvoice = async (
  deps: Deps,
  invoiceId: string,
  checkedPaymentIntentId?: string,
): Promise<ProcessResult> => {
  const [invoice, paymentIntentIds] = await Promise.all([
    deps.stripe.retrieveInvoice(invoiceId),
    deps.stripe.listInvoicePaymentIntentIds(invoiceId),
  ]);
  // A Checkout with invoice creation pays this invoice too; the payment belongs to the session.
  if (
    paymentIntentIds.length > 0 &&
    paymentIntentIds[0] !== checkedPaymentIntentId
  ) {
    const sessionId = await deps.stripe.findCheckoutSessionIdByPaymentIntent(
      paymentIntentIds[0],
    );
    if (sessionId) return ingestCheckoutSession(deps, sessionId);
  }
  const [lines, paymentIntents] = await Promise.all([
    deps.stripe.listInvoiceLines(invoice.id),
    Promise.all(
      paymentIntentIds.map((id) => deps.stripe.retrievePaymentIntent(id)),
    ),
  ]);
  return storeRecord(
    deps,
    invoiceToRecord(
      invoice,
      lines,
      paymentIntents.map((pi) => ({
        paymentIntentId: pi.id,
        charge: latestCharge(pi),
      })),
    ),
  );
};

// Stores the payment that owns the PaymentIntent (see the invariants above). `skipInvoiceIds` lets
// the backfill avoid re-ingesting invoices it has already processed.
export const ingestPaymentIntent = async (
  deps: Deps,
  paymentIntentId: string,
  skipInvoiceIds?: ReadonlySet<string>,
): Promise<ProcessResult> => {
  const sessionId =
    await deps.stripe.findCheckoutSessionIdByPaymentIntent(paymentIntentId);
  if (sessionId) return ingestCheckoutSession(deps, sessionId);
  const invoiceId =
    await deps.stripe.findInvoiceIdByPaymentIntent(paymentIntentId);
  if (invoiceId) {
    if (skipInvoiceIds?.has(invoiceId)) {
      return { status: "ignored", message: `請求書 ${invoiceId} は処理済み` };
    }
    return ingestInvoice(deps, invoiceId, paymentIntentId);
  }
  const paymentIntent =
    await deps.stripe.retrievePaymentIntent(paymentIntentId);
  return storeRecord(
    deps,
    paymentIntentToRecord(paymentIntent, latestCharge(paymentIntent)),
  );
};

// Refunds / disputes hang off a stored payment. If it is not found by charge / PaymentIntent (its own
// event failed, it predates the backfill, or it is a non-default payment of an invoice), ingest the
// owner first and use the row that returns, so arrival order does not matter.
const resolvePaymentId = async (
  deps: Deps,
  chargeId: string | null,
  paymentIntentId: string | null,
): Promise<number> => {
  const existing = await deps.repo.findPaymentId({ chargeId, paymentIntentId });
  if (existing !== null) return existing;
  let piId = paymentIntentId;
  if (!piId && chargeId) {
    piId = expandableId(
      (await deps.stripe.retrieveCharge(chargeId)).payment_intent,
    );
  }
  if (piId) {
    const result = await ingestPaymentIntent(deps, piId);
    if (result.status === "processed" && result.paymentId !== undefined) {
      return result.paymentId;
    }
  }
  throw new StripePaymentNotFoundError(
    `返金・チャージバックの元の決済が見つかりません（charge: ${chargeId ?? "-"}, payment_intent: ${piId ?? "-"}）。`,
  );
};

export const ingestRefund = async (
  deps: Deps,
  refund: Stripe.Refund,
  livemode: boolean,
): Promise<ProcessResult> => {
  const paymentId = await resolvePaymentId(
    deps,
    expandableId(refund.charge),
    expandableId(refund.payment_intent),
  );
  await deps.repo.upsertRefund(paymentId, refundToRow(refund, livemode));
  return { status: "processed" };
};

export const ingestDispute = async (
  deps: Deps,
  disputeId: string,
): Promise<ProcessResult> => {
  const dispute = await deps.stripe.retrieveDispute(disputeId);
  const paymentId = await resolvePaymentId(
    deps,
    expandableId(dispute.charge),
    expandableId(dispute.payment_intent),
  );
  await deps.repo.upsertDispute(paymentId, disputeToRow(dispute));
  return { status: "processed" };
};

// Every payout event re-reads the payout. The transaction list is downloaded only when asked
// (payout.reconciliation_completed and the backfill), since a list is complete only after
// reconciliation and later status events would just download the same list again; the upsert keeps
// the stored list otherwise.
export const ingestPayout = async (
  deps: Deps,
  payoutId: string,
  { withTransactions }: { withTransactions: boolean },
): Promise<ProcessResult> => {
  const payout = await deps.stripe.retrievePayout(payoutId);
  const row = payoutToRow(payout);
  // Status first, so a failing list call (e.g. a key permission) still records that the payout is
  // reconciled and the list shows it as missing its breakdown rather than waiting for Stripe.
  await deps.repo.upsertPayout({ payout: row, transactions: null });
  if (withTransactions && canListPayoutTransactions(payout)) {
    const transactions = payoutTransactionsToRows(
      payout,
      await deps.stripe.listPayoutTransactions(payout.id),
    );
    await deps.repo.upsertPayout({ payout: row, transactions });
  }
  return { status: "processed" };
};

const objectId = (event: Stripe.Event): string =>
  (event.data.object as { id: string }).id;

export const processStripeEvent = async (
  deps: Deps,
  event: Stripe.Event,
): Promise<ProcessResult> => {
  // Keep the cases in sync with the Webhook event list in docs/setup.md.
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return ingestCheckoutSession(deps, objectId(event));
    case "invoice.paid":
      return ingestInvoice(deps, objectId(event));
    case "payment_intent.succeeded":
      return ingestPaymentIntent(deps, objectId(event));
    case "charge.updated": {
      // Capture is asynchronous, so the balance transaction (fee) often appears only here.
      const charge = await deps.stripe.retrieveCharge(objectId(event));
      const piId = expandableId(charge.payment_intent);
      if (charge.status !== "succeeded" || !piId) {
        return { status: "ignored", message: "成功した決済の Charge ではない" };
      }
      return ingestPaymentIntent(deps, piId);
    }
    case "charge.refunded": {
      const refunds = await deps.stripe.listRefundsForCharge(objectId(event));
      for (const refund of refunds) {
        await ingestRefund(deps, refund, event.livemode);
      }
      return { status: "processed" };
    }
    case "refund.created":
    case "refund.updated":
    case "refund.failed":
      return ingestRefund(
        deps,
        await deps.stripe.retrieveRefund(objectId(event)),
        event.livemode,
      );
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed":
      return ingestDispute(deps, objectId(event));
    case "payout.created":
    case "payout.updated":
    case "payout.paid":
    case "payout.failed":
    case "payout.canceled":
      return ingestPayout(deps, objectId(event), { withTransactions: false });
    case "payout.reconciliation_completed":
      return ingestPayout(deps, objectId(event), { withTransactions: true });
    default:
      return { status: "ignored", message: `未対応のイベント ${event.type}` };
  }
};
