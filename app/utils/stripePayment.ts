// Pure helpers for the Stripe payment list (/stripe-payments). Amounts are JPY integers.

import type { Database } from "../lib/database.types";
import { buildCsv } from "./csv";
import {
  addMonths,
  currentJstMonth,
  formatDateTimeToJp,
  isMonthKey,
} from "./formatter";
import {
  COUNTED_REFUND_STATUSES,
  STRIPE_NO_ITEM_NAME,
  stripePaymentName,
  STRIPE_ROUTING_ENABLED,
} from "./stripeAssignment";

type Tables = Database["public"]["Tables"];

export type StripePaymentListRow = Tables["stripe_payments"]["Row"] & {
  stripe_payment_items: Tables["stripe_payment_items"]["Row"][];
  stripe_refunds: Tables["stripe_refunds"]["Row"][];
  stripe_disputes: Tables["stripe_disputes"]["Row"][];
};

export type StripePaymentKindFilter = "all" | "one_time" | "subscription";

export type StripePaymentFilters = {
  // Exact item name (see paymentItemName); "" = all.
  itemName: string;
  kind: StripePaymentKindFilter;
  refundedOnly: boolean;
};

export const DEFAULT_STRIPE_PAYMENT_FILTERS: StripePaymentFilters = {
  itemName: "",
  kind: "all",
  refundedOnly: false,
};

export const STRIPE_PAYMENT_KIND_LABELS: Record<string, string> = {
  one_time: "単発",
  subscription: "サブスク",
};

// One definition: the list column and the item filter / per-item keys must show the same label.
export const NO_ITEM_NAME_LABEL = STRIPE_NO_ITEM_NAME;

export type StripePaymentTab =
  | "list"
  | "payouts"
  | "unassigned"
  | "assignments";

const ALL_STRIPE_PAYMENT_TABS: { value: StripePaymentTab; label: string }[] = [
  { value: "list", label: "決済一覧" },
  { value: "payouts", label: "入金" },
  { value: "unassigned", label: "未振り分け" },
  { value: "assignments", label: "振り分け表" },
];

const ROUTING_TABS: ReadonlySet<StripePaymentTab> = new Set<StripePaymentTab>([
  "unassigned",
  "assignments",
]);

export const STRIPE_PAYMENT_TABS = STRIPE_ROUTING_ENABLED
  ? ALL_STRIPE_PAYMENT_TABS
  : ALL_STRIPE_PAYMENT_TABS.filter((tab) => !ROUTING_TABS.has(tab.value));

export const resolveStripePaymentTab = (
  tabParam: string | null | undefined,
): StripePaymentTab =>
  STRIPE_PAYMENT_TABS.some((tab) => tab.value === tabParam)
    ? (tabParam as StripePaymentTab)
    : "list";

export const resolveStripePaymentMonth = (
  monthParam: string | null | undefined,
  now: Date = new Date(),
): string =>
  monthParam && isMonthKey(monthParam) ? monthParam : currentJstMonth(now);

// [start, end) of a JST month as ISO timestamps, for filtering timestamptz columns.
export const jstMonthRange = (month: string) => ({
  start: new Date(`${month}-01T00:00:00+09:00`).toISOString(),
  endExclusive: new Date(
    `${addMonths(month, 1)}-01T00:00:00+09:00`,
  ).toISOString(),
});

export const refundedAmount = (payment: StripePaymentListRow): number =>
  payment.stripe_refunds
    .filter((refund) => COUNTED_REFUND_STATUSES.has(refund.status))
    .reduce((sum, refund) => sum + refund.amount, 0);

// Consumption tax of the payment amount (refunds not deducted): the tax Stripe computed when it has
// one, otherwise the amount taken as 10% tax-inclusive, i.e. amount * 10 / 110 with fractions of a yen
// truncated. amount / 11 is the same value and exact for integers in floating point.
export const consumptionTax = (
  payment: Pick<StripePaymentListRow, "amount" | "tax">,
): number => payment.tax ?? Math.floor(payment.amount / 11);

export const isStripeComputedTax = (
  payment: Pick<StripePaymentListRow, "tax">,
): boolean => payment.tax !== null;

// Net = amount - fee - refunds. An unknown fee (NULL) counts as 0 here; the list shows it as "-".
export const netAmount = (payment: StripePaymentListRow): number =>
  payment.amount - (payment.fee ?? 0) - refundedAmount(payment);

export const itemNames = (payment: StripePaymentListRow): string[] => {
  const names = [...payment.stripe_payment_items]
    .sort((a, b) => a.line_no - b.line_no)
    .map((item) => item.name.trim())
    .filter((name) => name.length > 0);
  return names.length > 0 ? names : [NO_ITEM_NAME_LABEL];
};

// Grouping / filter key: the same name the profit and loss statement uses ("A / B" for a payment with
// several lines), so per-item totals add up to the month total without splitting fees or refunds.
export const paymentItemName = (payment: StripePaymentListRow): string =>
  stripePaymentName(payment.stripe_payment_items);

export const stripeItemNameOptions = (
  payments: StripePaymentListRow[],
): string[] =>
  Array.from(new Set(payments.map(paymentItemName))).sort((a, b) =>
    a.localeCompare(b, "ja"),
  );

export const filterStripePayments = (
  payments: StripePaymentListRow[],
  filters: StripePaymentFilters,
): StripePaymentListRow[] =>
  payments.filter((payment) => {
    if (filters.kind !== "all" && payment.kind !== filters.kind) return false;
    if (filters.refundedOnly && refundedAmount(payment) === 0) return false;
    if (
      filters.itemName !== "" &&
      paymentItemName(payment) !== filters.itemName
    )
      return false;
    return true;
  });

export type StripePaymentSummary = {
  count: number;
  amount: number;
  tax: number;
  fee: number;
  refunded: number;
  net: number;
  // Payments whose fee is not known yet: the fee / net totals are then provisional.
  unknownFeeCount: number;
};

export const summarizeStripePayments = (
  payments: StripePaymentListRow[],
): StripePaymentSummary =>
  payments.reduce<StripePaymentSummary>(
    (acc, payment) => ({
      count: acc.count + 1,
      amount: acc.amount + payment.amount,
      tax: acc.tax + consumptionTax(payment),
      fee: acc.fee + (payment.fee ?? 0),
      refunded: acc.refunded + refundedAmount(payment),
      net: acc.net + netAmount(payment),
      unknownFeeCount: acc.unknownFeeCount + (payment.fee === null ? 1 : 0),
    }),
    {
      count: 0,
      amount: 0,
      tax: 0,
      fee: 0,
      refunded: 0,
      net: 0,
      unknownFeeCount: 0,
    },
  );

export type StripeItemSummary = StripePaymentSummary & { itemName: string };

// Per item name, largest amount first.
export const summarizeStripePaymentsByItem = (
  payments: StripePaymentListRow[],
): StripeItemSummary[] => {
  const groups = new Map<string, StripePaymentListRow[]>();
  payments.forEach((payment) => {
    const name = paymentItemName(payment);
    groups.set(name, [...(groups.get(name) ?? []), payment]);
  });
  return Array.from(groups, ([itemName, rows]) => ({
    itemName,
    ...summarizeStripePayments(rows),
  })).sort(
    (a, b) => b.amount - a.amount || a.itemName.localeCompare(b.itemName, "ja"),
  );
};

// Link to the payment in the Stripe dashboard (test mode lives under /test).
export const stripeDashboardUrl = (
  payment: StripePaymentListRow,
): string | null => {
  const base = payment.livemode
    ? "https://dashboard.stripe.com"
    : "https://dashboard.stripe.com/test";
  if (payment.payment_intent_id) {
    return `${base}/payments/${payment.payment_intent_id}`;
  }
  if (payment.source_type === "invoice") {
    return `${base}/invoices/${payment.source_id}`;
  }
  return null;
};

export type StripePaymentStatus = "paid" | "partially_refunded" | "refunded";

export const stripePaymentStatus = (
  payment: StripePaymentListRow,
): StripePaymentStatus => {
  const refunded = refundedAmount(payment);
  if (refunded >= payment.amount && payment.amount > 0) return "refunded";
  return refunded > 0 ? "partially_refunded" : "paid";
};

export const STRIPE_PAYMENT_STATUS_LABELS: Record<StripePaymentStatus, string> =
  {
    paid: "支払い済み",
    partially_refunded: "一部返金",
    refunded: "全額返金",
  };

export const STRIPE_PAYMENT_CSV_HEADER = [
  "決済日時",
  "顧客名",
  "項目名",
  "種別",
  "決済額",
  "消費税",
  "消費税の算出",
  "手数料",
  "返金額",
  "差引額",
  "状態",
  "チャージバック",
  "テスト",
  "Stripe ID",
];

// One row per payment, in the order given. An unknown fee is left empty (the list shows "-").
export const stripePaymentsCsv = (payments: StripePaymentListRow[]): string =>
  buildCsv(
    STRIPE_PAYMENT_CSV_HEADER,
    payments.map((payment) => [
      formatDateTimeToJp(payment.paid_at),
      payment.customer_name,
      itemNames(payment).join(" / "),
      STRIPE_PAYMENT_KIND_LABELS[payment.kind] ?? payment.kind,
      payment.amount,
      consumptionTax(payment),
      isStripeComputedTax(payment) ? "Stripe" : "内税10%",
      payment.fee,
      refundedAmount(payment),
      netAmount(payment),
      STRIPE_PAYMENT_STATUS_LABELS[stripePaymentStatus(payment)],
      payment.stripe_disputes.length > 0 ? "あり" : "",
      payment.livemode ? "" : "テスト",
      payment.payment_intent_id ?? payment.source_id,
    ]),
  );
