// Turns a verified Stripe event into stripe_* rows. Stripe and the database are injected (StripeGateway /
// StripePaymentRepository) so the flow is unit-testable; the webhook route and the backfill script
// pass the real implementations.
//
// Invariants:
// - Idempotent: every write is an upsert keyed by a Stripe id, so redelivered or reordered events
//   converge to the same rows.
// - One payment is stored once: a one-off Checkout payment is keyed by its Checkout Session, an
//   invoice payment by its invoice. payment_intent.succeeded fires for both, so it resolves the
//   owning session / invoice first and only stores a bare PaymentIntent when neither exists.

import type Stripe from "stripe";
import {
  checkoutSessionToRecord,
  disputeToRow,
  expandableId,
  invoiceToRecord,
  isSkip,
  paymentIntentToRecord,
  refundToRow,
  type StripeDisputeRow,
  type StripePaymentRecord,
  type StripeRefundRow,
} from "./stripePaymentMapping";

export const HANDLED_STRIPE_EVENT_TYPES = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "invoice.paid",
  "payment_intent.succeeded",
  "charge.refunded",
  "refund.created",
  "refund.updated",
  "refund.failed",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
] as const;

export type StripeGateway = {
  retrieveCheckoutSession(id: string): Promise<Stripe.Checkout.Session>;
  listCheckoutLineItems(sessionId: string): Promise<Stripe.LineItem[]>;
  findCheckoutSessionIdByPaymentIntent(
    paymentIntentId: string,
  ): Promise<string | null>;
  retrieveInvoice(id: string): Promise<Stripe.Invoice>;
  listInvoiceLines(invoiceId: string): Promise<Stripe.InvoiceLineItem[]>;
  // Paid payment of the invoice (the default one when several exist).
  findInvoicePaymentIntentId(invoiceId: string): Promise<string | null>;
  findInvoiceIdByPaymentIntent(paymentIntentId: string): Promise<string | null>;
  // PaymentIntent with latest_charge.balance_transaction expanded.
  retrievePaymentIntent(id: string): Promise<Stripe.PaymentIntent>;
  retrieveCharge(id: string): Promise<Stripe.Charge>;
  listRefundsForCharge(chargeId: string): Promise<Stripe.Refund[]>;
  retrieveRefund(id: string): Promise<Stripe.Refund>;
  retrieveDispute(id: string): Promise<Stripe.Dispute>;
};

export type StripePaymentRepository = {
  upsertPayment(record: StripePaymentRecord): Promise<number>;
  findPaymentId(ids: {
    chargeId: string | null;
    paymentIntentId: string | null;
  }): Promise<number | null>;
  upsertRefund(paymentId: number, row: StripeRefundRow): Promise<void>;
  upsertDispute(paymentId: number, row: StripeDisputeRow): Promise<void>;
};

export type ProcessResult =
  | { status: "processed"; message?: string }
  | { status: "ignored"; message: string };

type Deps = { stripe: StripeGateway; repo: StripePaymentRepository };

const latestCharge = (
  paymentIntent: Stripe.PaymentIntent | null,
): Stripe.Charge | null => {
  const charge = paymentIntent?.latest_charge;
  return charge && typeof charge !== "string" ? charge : null;
};

const storeRecord = async (
  deps: Deps,
  record: ReturnType<typeof checkoutSessionToRecord>,
): Promise<ProcessResult> => {
  if (isSkip(record)) return { status: "ignored", message: record.skip };
  await deps.repo.upsertPayment(record);
  return { status: "processed" };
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

export const ingestInvoice = async (
  deps: Deps,
  invoiceId: string,
): Promise<ProcessResult> => {
  const invoice = await deps.stripe.retrieveInvoice(invoiceId);
  const [lines, paymentIntentId] = await Promise.all([
    deps.stripe.listInvoiceLines(invoice.id),
    deps.stripe.findInvoicePaymentIntentId(invoice.id),
  ]);
  const paymentIntent = paymentIntentId
    ? await deps.stripe.retrievePaymentIntent(paymentIntentId)
    : null;
  return storeRecord(
    deps,
    invoiceToRecord(
      invoice,
      lines,
      paymentIntentId,
      latestCharge(paymentIntent),
    ),
  );
};

// Stores the payment that owns the PaymentIntent, under its Checkout Session / invoice when it has one.
export const ingestPaymentIntent = async (
  deps: Deps,
  paymentIntentId: string,
): Promise<ProcessResult> => {
  const sessionId =
    await deps.stripe.findCheckoutSessionIdByPaymentIntent(paymentIntentId);
  if (sessionId) return ingestCheckoutSession(deps, sessionId);
  const invoiceId =
    await deps.stripe.findInvoiceIdByPaymentIntent(paymentIntentId);
  if (invoiceId) return ingestInvoice(deps, invoiceId);
  const paymentIntent =
    await deps.stripe.retrievePaymentIntent(paymentIntentId);
  return storeRecord(
    deps,
    paymentIntentToRecord(paymentIntent, latestCharge(paymentIntent)),
  );
};

export class StripePaymentNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StripePaymentNotFoundError";
  }
}

// Refunds / disputes hang off a stored payment. If the payment is missing (e.g. its own event failed
// or predates the backfill), ingest it first so arrival order does not matter.
const resolvePaymentId = async (
  deps: Deps,
  chargeId: string | null,
  paymentIntentId: string | null,
): Promise<number> => {
  const ids = { chargeId, paymentIntentId };
  const existing = await deps.repo.findPaymentId(ids);
  if (existing !== null) return existing;
  let piId = paymentIntentId;
  if (!piId && chargeId) {
    piId = expandableId(
      (await deps.stripe.retrieveCharge(chargeId)).payment_intent,
    );
  }
  if (piId) {
    await ingestPaymentIntent(deps, piId);
    const ingested = await deps.repo.findPaymentId({
      chargeId,
      paymentIntentId: piId,
    });
    if (ingested !== null) return ingested;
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

const objectId = (event: Stripe.Event): string =>
  (event.data.object as { id: string }).id;

export const processStripeEvent = async (
  deps: Deps,
  event: Stripe.Event,
): Promise<ProcessResult> => {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return ingestCheckoutSession(deps, objectId(event));
    case "invoice.paid":
      return ingestInvoice(deps, objectId(event));
    case "payment_intent.succeeded":
      return ingestPaymentIntent(deps, objectId(event));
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
    default:
      return { status: "ignored", message: `未対応のイベント ${event.type}` };
  }
};
