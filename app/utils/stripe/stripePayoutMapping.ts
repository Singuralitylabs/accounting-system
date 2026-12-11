// Pure conversion of Stripe payouts and their balance transactions into stripe_payouts /
// stripe_payout_transactions rows (tests/utils/stripePayoutMapping.test.ts).

import type Stripe from "stripe";
import {
  assertSupportedCurrency,
  expandableId,
  SUPPORTED_CURRENCY,
  unixToIso,
} from "./stripePaymentMapping";

export type StripePayoutRow = {
  id: string;
  amount: number;
  currency: string;
  status: string;
  automatic: boolean;
  reconciliation_status: string;
  arrival_at: string;
  stripe_created_at: string;
  failure_message: string | null;
  livemode: boolean;
};

export type StripePayoutTransactionRow = {
  id: string;
  type: string;
  reporting_category: string;
  amount: number;
  fee: number;
  net: number;
  source_id: string | null;
  charge_id: string | null;
  payment_intent_id: string | null;
  description: string | null;
  transacted_at: string;
};

export type StripePayoutRecord = {
  payout: StripePayoutRow;
  // null = not fetched (keeps the stored list).
  transactions: StripePayoutTransactionRow[] | null;
};

export const payoutToRow = (payout: Stripe.Payout): StripePayoutRow => {
  assertSupportedCurrency(payout.currency, `Payout ${payout.id}`);
  return {
    id: payout.id,
    amount: payout.amount,
    currency: SUPPORTED_CURRENCY,
    status: payout.status,
    automatic: payout.automatic,
    reconciliation_status: payout.reconciliation_status,
    arrival_at: unixToIso(payout.arrival_date),
    stripe_created_at: unixToIso(payout.created),
    failure_message: payout.failure_message ?? null,
    livemode: payout.livemode,
  };
};

// Stripe lists a payout's transactions only for automatic payouts, and completely only once
// reconciliation has completed.
export const canListPayoutTransactions = (payout: Stripe.Payout): boolean =>
  payout.automatic && payout.reconciliation_status === "completed";

type SourceObject = {
  id: string;
  object?: string;
  charge?: unknown;
  payment_intent?: unknown;
};

const asSourceObject = (
  source: Stripe.BalanceTransaction["source"],
): SourceObject | null =>
  source && typeof source !== "string" ? (source as SourceObject) : null;

// The charge / PaymentIntent the transaction belongs to, from the expanded source: a charge (or a
// "payment" for some payment methods) is itself the charge; a refund / dispute points to one.
const linkedIds = (source: SourceObject | null) => {
  if (!source) return { chargeId: null, paymentIntentId: null };
  const asId = (value: unknown) =>
    expandableId(value as string | { id: string } | null | undefined);
  if (source.object === "charge") {
    return {
      chargeId: source.id,
      paymentIntentId: asId(source.payment_intent),
    };
  }
  return {
    chargeId: asId(source.charge),
    paymentIntentId: asId(source.payment_intent),
  };
};

// `transactions` must have `source` expanded. The payout's own transaction is left out: it is the
// transfer itself, not part of the breakdown.
export const payoutTransactionsToRows = (
  payout: Stripe.Payout,
  transactions: Stripe.BalanceTransaction[],
): StripePayoutTransactionRow[] => {
  const payoutTransactionId = expandableId(payout.balance_transaction);
  return transactions
    .filter(
      (bt) =>
        bt.id !== payoutTransactionId &&
        !(bt.type === "payout" && expandableId(bt.source) === payout.id),
    )
    .map((bt) => {
      assertSupportedCurrency(bt.currency, `BalanceTransaction ${bt.id}`);
      const source = asSourceObject(bt.source);
      const { chargeId, paymentIntentId } = linkedIds(source);
      return {
        id: bt.id,
        type: bt.type,
        reporting_category: bt.reporting_category,
        amount: bt.amount,
        fee: bt.fee,
        net: bt.net,
        source_id: expandableId(bt.source),
        charge_id: chargeId,
        payment_intent_id: paymentIntentId,
        description: bt.description ?? null,
        transacted_at: unixToIso(bt.created),
      };
    });
};
