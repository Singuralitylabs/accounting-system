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

// Charges (and "payment" objects of some payment methods, py_) are the charge of the payment; other
// sources (refunds, disputes, ...) are linked to their payment at read time through stripe_refunds /
// stripe_disputes. Sources are deliberately not expanded: expansion fails the whole list call when the
// restricted key cannot read one of the source types, and makes the pages slow.
const CHARGE_SOURCE_PATTERN = /^(ch|py)_/;

// The payout's own transaction is left out: it is the transfer itself, not part of the breakdown.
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
      const sourceId = expandableId(bt.source);
      return {
        id: bt.id,
        type: bt.type,
        reporting_category: bt.reporting_category,
        amount: bt.amount,
        fee: bt.fee,
        net: bt.net,
        source_id: sourceId,
        charge_id:
          sourceId && CHARGE_SOURCE_PATTERN.test(sourceId) ? sourceId : null,
        description: bt.description ?? null,
        transacted_at: unixToIso(bt.created),
      };
    });
};
