// Pure helpers for the Stripe payout tab (/stripe-payments?tab=payouts). Amounts are JPY integers.

import type { Database } from "../lib/database.types";
import { buildCsv } from "./csv";
import { formatDateTimeToJp } from "./formatter";
import { stripePaymentName } from "./stripeAssignment";

type Tables = Database["public"]["Tables"];

export type StripePayoutTransactionRow =
  Tables["stripe_payout_transactions"]["Row"];

export type StripePayoutListRow = Tables["stripe_payouts"]["Row"] & {
  transactions: StripePayoutTransactionRow[];
};

export type StripePayoutLinkedPayment = Pick<
  Tables["stripe_payments"]["Row"],
  "id" | "charge_id" | "payment_intent_id" | "customer_name"
> & {
  stripe_payment_items: Pick<
    Tables["stripe_payment_items"]["Row"],
    "line_no" | "name"
  >[];
};

export const STRIPE_PAYOUT_STATUS_LABELS: Record<string, string> = {
  paid: "入金済み",
  pending: "処理中",
  in_transit: "振込中",
  canceled: "取り消し",
  failed: "失敗",
};

export const stripePayoutStatusLabel = (status: string): string =>
  STRIPE_PAYOUT_STATUS_LABELS[status] ?? status;

// Breakdown buckets, by Stripe's reporting_category
// (https://docs.stripe.com/reports/reporting-categories).
export type PayoutCategory =
  | "charge"
  | "refund"
  | "dispute"
  | "fee"
  | "adjustment";

const CATEGORY_BY_REPORTING: Record<string, PayoutCategory> = {
  charge: "charge",
  refund: "refund",
  refund_failure: "refund",
  dispute: "dispute",
  dispute_reversal: "dispute",
  fee: "fee",
};

// Anything not listed (other_adjustment, payout_reversal, ...) is an adjustment.
export const payoutCategory = (
  transaction: Pick<StripePayoutTransactionRow, "reporting_category">,
): PayoutCategory =>
  CATEGORY_BY_REPORTING[transaction.reporting_category] ?? "adjustment";

const REPORTING_CATEGORY_LABELS: Record<string, string> = {
  charge: "決済",
  refund: "返金",
  refund_failure: "返金の失敗",
  dispute: "チャージバック",
  dispute_reversal: "チャージバックの取り消し",
  fee: "Stripe 手数料",
  other_adjustment: "調整",
  payout_reversal: "入金の取り消し",
  payout: "入金",
};

export const payoutTransactionLabel = (
  transaction: Pick<StripePayoutTransactionRow, "reporting_category" | "type">,
): string =>
  REPORTING_CATEGORY_LABELS[transaction.reporting_category] ??
  `その他（${transaction.type}）`;

export type PayoutBreakdown = {
  // Gross amounts; refunds / disputes / adjustments are signed as Stripe records them (usually < 0).
  charges: number;
  refunds: number;
  disputes: number;
  adjustments: number;
  // Stripe fees as a positive cost: the fee of every transaction plus standalone fee transactions.
  fees: number;
  // charges + refunds + disputes + adjustments - fees, which equals the sum of every transaction's net.
  net: number;
  count: number;
};

const EMPTY_BREAKDOWN: PayoutBreakdown = {
  charges: 0,
  refunds: 0,
  disputes: 0,
  adjustments: 0,
  fees: 0,
  net: 0,
  count: 0,
};

export const payoutBreakdown = (
  transactions: StripePayoutTransactionRow[],
): PayoutBreakdown =>
  transactions.reduce<PayoutBreakdown>((acc, t) => {
    const category = payoutCategory(t);
    const next = { ...acc, count: acc.count + 1, net: acc.net + t.net };
    // A standalone fee transaction carries the fee in its (negative) amount.
    next.fees += t.fee - (category === "fee" ? t.amount : 0);
    if (category === "charge") next.charges += t.amount;
    if (category === "refund") next.refunds += t.amount;
    if (category === "dispute") next.disputes += t.amount;
    if (category === "adjustment") next.adjustments += t.amount;
    return next;
  }, EMPTY_BREAKDOWN);

export const sumBreakdowns = (list: PayoutBreakdown[]): PayoutBreakdown =>
  list.reduce<PayoutBreakdown>(
    (acc, b) => ({
      charges: acc.charges + b.charges,
      refunds: acc.refunds + b.refunds,
      disputes: acc.disputes + b.disputes,
      adjustments: acc.adjustments + b.adjustments,
      fees: acc.fees + b.fees,
      net: acc.net + b.net,
      count: acc.count + b.count,
    }),
    EMPTY_BREAKDOWN,
  );

export type PayoutDetailState =
  // Transactions are stored and add up to the payout amount.
  | "complete"
  // Stored, but the sum differs from the payout amount (should not happen; check in Stripe).
  | "mismatch"
  // Manual payouts have no per-payout transaction list in Stripe.
  | "manual"
  // Stripe has not reconciled the payout yet (the list comes with payout.reconciliation_completed).
  | "pending";

export const payoutDetailState = (
  payout: StripePayoutListRow,
): PayoutDetailState => {
  if (!payout.automatic) return "manual";
  if (payout.transactions_synced_at === null) return "pending";
  return payoutBreakdown(payout.transactions).net === payout.amount
    ? "complete"
    : "mismatch";
};

export type PayoutPaymentIndex = {
  byCharge: Map<string, StripePayoutLinkedPayment>;
  byPaymentIntent: Map<string, StripePayoutLinkedPayment>;
};

export const buildPayoutPaymentIndex = (
  payments: StripePayoutLinkedPayment[],
): PayoutPaymentIndex => {
  const byCharge = new Map<string, StripePayoutLinkedPayment>();
  const byPaymentIntent = new Map<string, StripePayoutLinkedPayment>();
  payments.forEach((payment) => {
    if (payment.charge_id) byCharge.set(payment.charge_id, payment);
    if (payment.payment_intent_id) {
      byPaymentIntent.set(payment.payment_intent_id, payment);
    }
  });
  return { byCharge, byPaymentIntent };
};

export const linkedPaymentOf = (
  transaction: Pick<
    StripePayoutTransactionRow,
    "charge_id" | "payment_intent_id"
  >,
  index: PayoutPaymentIndex,
): StripePayoutLinkedPayment | null =>
  (transaction.charge_id && index.byCharge.get(transaction.charge_id)) ||
  (transaction.payment_intent_id &&
    index.byPaymentIntent.get(transaction.payment_intent_id)) ||
  null;

export const linkedPaymentItemName = (
  payment: StripePayoutLinkedPayment | null,
): string | null =>
  payment ? stripePaymentName(payment.stripe_payment_items) : null;

// Arrival is a date in Stripe; shown as the JST calendar date.
export const formatPayoutDate = (value: string): string =>
  new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(value));

export const STRIPE_PAYOUT_CSV_HEADER = [
  "入金日",
  "入金 ID",
  "入金額",
  "入金の状態",
  "取引日時",
  "区分",
  "顧客名",
  "項目名",
  "説明",
  "金額",
  "手数料",
  "差引額",
  "取引 ID",
];

// One row per transaction; a payout without stored transactions still gets one row so every payout
// appears in the file.
export const stripePayoutsCsv = (
  payouts: StripePayoutListRow[],
  index: PayoutPaymentIndex,
): string =>
  buildCsv(
    STRIPE_PAYOUT_CSV_HEADER,
    payouts.flatMap((payout) => {
      const head = [
        formatPayoutDate(payout.arrival_at),
        payout.id,
        payout.amount,
        stripePayoutStatusLabel(payout.status),
      ];
      if (payout.transactions.length === 0) {
        return [[...head, "", "", "", "", "", "", "", "", ""]];
      }
      return payout.transactions.map((t) => {
        const payment = linkedPaymentOf(t, index);
        return [
          ...head,
          formatDateTimeToJp(t.transacted_at),
          payoutTransactionLabel(t),
          payment?.customer_name ?? "",
          linkedPaymentItemName(payment) ?? "",
          t.description ?? "",
          t.amount,
          t.fee,
          t.net,
          t.id,
        ];
      });
    }),
  );
