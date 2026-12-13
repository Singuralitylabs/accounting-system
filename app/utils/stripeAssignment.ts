// Pure logic that routes Stripe payments to teams / matters and turns them into profit and loss
// lines. Shared by the statement (profitLossLogic.ts) and the assignment screens.

import type { Database } from "../lib/database.types";
import type {
  StripeLine,
  StripeLineSourceType,
  StripeUnassignedSummary,
} from "../types/types";

type Tables = Database["public"]["Tables"];

type EmbeddedMatter = { matters: { title: string; team: string } | null };

export type StripeItemMappingRow = Pick<
  Tables["stripe_item_mappings"]["Row"],
  "id" | "product_id" | "price_id" | "team" | "matter_id"
> &
  EmbeddedMatter;

export type StripePaymentAssignmentRow = Pick<
  Tables["stripe_payment_assignments"]["Row"],
  "payment_id" | "team" | "matter_id"
> &
  EmbeddedMatter;

export type StripePLItem = {
  line_no: number;
  product_id: string | null;
  price_id: string | null;
  name: string;
  amount: number;
};

export type StripePLRefund = {
  id: string;
  amount: number;
  status: string;
  refunded_at: string;
};

// Row of get_stripe_pl_payments with items / refunds parsed.
export type StripePLPayment = {
  id: number;
  paid_at: string;
  amount: number;
  fee: number | null;
  items: StripePLItem[];
  refunds: StripePLRefund[];
};

export type StripePLSource = {
  payments: StripePLPayment[];
  mappings: StripeItemMappingRow[];
  assignments: StripePaymentAssignmentRow[];
};

// Routing payments to teams and counting them in the P&L is paused until accounting decides how
// payments should be linked: /stripe-payments only lists payments and the P&L ignores Stripe. The
// routing tables, server code and closing support stay so this flag alone restores the feature.
export const STRIPE_ROUTING_ENABLED = false;

export const EMPTY_STRIPE_PL_SOURCE: StripePLSource = {
  payments: [],
  mappings: [],
  assignments: [],
};

// Stored in closing lines' category (constant per line).
export const STRIPE_LINE_CATEGORY = "Stripe";

// Category used when comparing Stripe lines for post-closing diffs: includes the matter so moving a
// payment to another matter of the same team is still detected (and covered by skip records).
export const stripeDiffCategory = (matterId: number | null): string =>
  matterId === null
    ? STRIPE_LINE_CATEGORY
    : `${STRIPE_LINE_CATEGORY}:#${matterId}`;
export const STRIPE_FEE_ITEM = "支払手数料";
export const STRIPE_NO_ITEM_NAME = "（項目名なし）";

const STRIPE_SOURCE_TYPES: ReadonlySet<string> = new Set<StripeLineSourceType>([
  "stripe_sale",
  "stripe_refund",
  "stripe_fee",
]);

export const isStripeSourceType = (
  sourceType: string,
): sourceType is StripeLineSourceType => STRIPE_SOURCE_TYPES.has(sourceType);

// Failed / canceled refunds return no money. Same set as the payment list (stripePayment.ts).
export const COUNTED_REFUND_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "pending",
  "requires_action",
]);

export type StripeAssignmentTarget = {
  team: string;
  matterId: number | null;
  matterTitle: string | null;
};

export type StripeUnassignedReason = "no_items" | "unmapped" | "conflict";

export type StripeResolution =
  | {
      status: "assigned";
      target: StripeAssignmentTarget;
      via: "payment" | "mapping";
    }
  | { status: "unassigned"; reason: StripeUnassignedReason };

export type StripeMappingIndex = {
  byPrice: Map<string, StripeAssignmentTarget>;
  byProduct: Map<string, StripeAssignmentTarget>;
  byPayment: Map<number, StripeAssignmentTarget>;
};

// With a readable matter the matter's current team wins, so a later team change of the matter
// moves its Stripe revenue too (the stored team only matched it when the row was saved).
export const stripeRowTeam = (row: {
  team: string;
  matter_id: number | null;
  matters: { team: string } | null;
}): string =>
  row.matter_id !== null && row.matters ? row.matters.team : row.team;

const toTarget = (row: {
  team: string;
  matter_id: number | null;
  matters: { title: string; team: string } | null;
}): StripeAssignmentTarget => ({
  team: stripeRowTeam(row),
  matterId: row.matter_id,
  // A matter the viewer cannot read (or a dangling id) still routes by team.
  matterTitle: row.matter_id !== null ? (row.matters?.title ?? null) : null,
});

export const buildStripeMappingIndex = (
  mappings: readonly StripeItemMappingRow[],
  assignments: readonly StripePaymentAssignmentRow[],
): StripeMappingIndex => {
  const byPrice = new Map<string, StripeAssignmentTarget>();
  const byProduct = new Map<string, StripeAssignmentTarget>();
  mappings.forEach((mapping) => {
    if (mapping.price_id !== null) {
      byPrice.set(mapping.price_id, toTarget(mapping));
    } else {
      byProduct.set(mapping.product_id, toTarget(mapping));
    }
  });
  const byPayment = new Map(
    assignments.map((assignment) => [
      assignment.payment_id,
      toTarget(assignment),
    ]),
  );
  return { byPrice, byProduct, byPayment };
};

export const resolveStripeItem = (
  item: Pick<StripePLItem, "product_id" | "price_id">,
  index: StripeMappingIndex,
): StripeAssignmentTarget | null =>
  (item.price_id !== null ? index.byPrice.get(item.price_id) : undefined) ??
  (item.product_id !== null
    ? index.byProduct.get(item.product_id)
    : undefined) ??
  null;

const sameTarget = (a: StripeAssignmentTarget, b: StripeAssignmentTarget) =>
  a.team === b.team && a.matterId === b.matterId;

// Payment-level assignment wins. Otherwise every item must resolve to the same team and matter;
// splitting one payment across targets is not supported (assign the payment instead).
export const resolveStripePayment = (
  payment: {
    id: number;
    items: readonly Pick<StripePLItem, "product_id" | "price_id">[];
  },
  index: StripeMappingIndex,
): StripeResolution => {
  const assigned = index.byPayment.get(payment.id);
  if (assigned) {
    return { status: "assigned", target: assigned, via: "payment" };
  }
  if (payment.items.length === 0) {
    return { status: "unassigned", reason: "no_items" };
  }
  const targets = payment.items.map((item) => resolveStripeItem(item, index));
  if (targets.some((target) => target === null)) {
    return { status: "unassigned", reason: "unmapped" };
  }
  const [first, ...rest] = targets as StripeAssignmentTarget[];
  if (rest.some((target) => !sameTarget(first, target))) {
    return { status: "unassigned", reason: "conflict" };
  }
  return { status: "assigned", target: first, via: "mapping" };
};

export const STRIPE_UNASSIGNED_REASON_LABELS: Record<
  StripeUnassignedReason,
  string
> = {
  no_items: "商品がない決済",
  unmapped: "振り分け表に未登録の商品",
  conflict: "明細ごとに振り分け先が異なる",
};

// Validates the team / matter of a mapping or payment assignment (team options are checked by the caller).
// Inputs come from Server Actions, so types are re-checked at runtime.
export const normalizeStripeAssignmentInput = (input: {
  team: unknown;
  matterId: unknown;
}):
  | { ok: true; value: { team: string; matterId: number | null } }
  | { ok: false; message: string } => {
  const team = typeof input.team === "string" ? input.team.trim() : "";
  if (team === "") return { ok: false, message: "チームを選択してください。" };
  const matterId = input.matterId ?? null;
  if (
    matterId !== null &&
    (typeof matterId !== "number" ||
      !Number.isSafeInteger(matterId) ||
      matterId <= 0)
  ) {
    return { ok: false, message: "案件の指定が不正です。" };
  }
  return { ok: true, value: { team, matterId } };
};

// "YYYY-MM" of a timestamp in JST.
export const jstMonthKeyOf = (iso: string): string => {
  const shifted = new Date(new Date(iso).getTime() + 9 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 7);
};

export const stripePaymentName = (
  items: readonly Pick<StripePLItem, "line_no" | "name">[],
): string => {
  const names = [...items]
    .sort((a, b) => a.line_no - b.line_no)
    .map((item) => item.name.trim())
    .filter((name) => name.length > 0);
  return names.length > 0 ? names.join(" / ") : STRIPE_NO_ITEM_NAME;
};

const refundTotalInMonth = (payment: StripePLPayment, month: string): number =>
  payment.refunds
    .filter(
      (refund) =>
        COUNTED_REFUND_STATUSES.has(refund.status) &&
        jstMonthKeyOf(refund.refunded_at) === month,
    )
    .reduce((sum, refund) => sum + refund.amount, 0);

const SOURCE_ORDER: Record<StripeLine["sourceType"], number> = {
  stripe_sale: 0,
  stripe_refund: 1,
  stripe_fee: 2,
};

// Sales and fees count in the paid month, refunds in the refund month.
// Unassigned payments produce no lines; see summarizeStripeUnassigned.
export const buildStripeMonthLines = (
  month: string,
  source: StripePLSource,
): StripeLine[] => {
  const index = buildStripeMappingIndex(source.mappings, source.assignments);
  const lines: StripeLine[] = [];
  source.payments.forEach((payment) => {
    const resolution = resolveStripePayment(payment, index);
    if (resolution.status !== "assigned") return;
    const base = {
      paymentId: payment.id,
      name: stripePaymentName(payment.items),
      ...resolution.target,
    };
    if (jstMonthKeyOf(payment.paid_at) === month) {
      if (payment.amount > 0) {
        lines.push({
          ...base,
          sourceType: "stripe_sale",
          amount: payment.amount,
        });
      }
      if (payment.fee !== null && payment.fee > 0) {
        lines.push({ ...base, sourceType: "stripe_fee", amount: payment.fee });
      }
    }
    const refunded = refundTotalInMonth(payment, month);
    if (refunded > 0) {
      lines.push({ ...base, sourceType: "stripe_refund", amount: -refunded });
    }
  });
  return lines.sort(
    (a, b) =>
      a.paymentId - b.paymentId ||
      SOURCE_ORDER[a.sourceType] - SOURCE_ORDER[b.sourceType],
  );
};

// closedLineKeys ("source_type:source_id" of a closed month's lines): an unassigned payment whose
// sale / refund is still in the closing snapshot is counted there, so only the rest is reported.
export const summarizeStripeUnassigned = (
  month: string,
  source: StripePLSource,
  closedLineKeys: ReadonlySet<string> = new Set(),
): StripeUnassignedSummary => {
  const index = buildStripeMappingIndex(source.mappings, source.assignments);
  let count = 0;
  let amount = 0;
  source.payments.forEach((payment) => {
    if (resolveStripePayment(payment, index).status === "assigned") return;
    const sales =
      jstMonthKeyOf(payment.paid_at) === month &&
      !closedLineKeys.has(`stripe_sale:${payment.id}`)
        ? payment.amount
        : 0;
    const refunded = closedLineKeys.has(`stripe_refund:${payment.id}`)
      ? 0
      : refundTotalInMonth(payment, month);
    if (sales === 0 && refunded === 0) return;
    count += 1;
    amount += sales - refunded;
  });
  return { count, amount };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// Narrows the jsonb columns of get_stripe_pl_payments; malformed entries are dropped.
export const parseStripePLPayment = (row: {
  id: number;
  paid_at: string;
  amount: number;
  fee: number | null;
  items: unknown;
  refunds: unknown;
}): StripePLPayment => ({
  id: row.id,
  paid_at: row.paid_at,
  amount: Number(row.amount),
  fee: row.fee === null ? null : Number(row.fee),
  items: (Array.isArray(row.items) ? row.items : [])
    .filter(isRecord)
    .map((item) => ({
      line_no: Number(item.line_no ?? 0),
      product_id: typeof item.product_id === "string" ? item.product_id : null,
      price_id: typeof item.price_id === "string" ? item.price_id : null,
      name: typeof item.name === "string" ? item.name : "",
      amount: Number(item.amount ?? 0),
    })),
  refunds: (Array.isArray(row.refunds) ? row.refunds : [])
    .filter(isRecord)
    .filter(
      (refund) =>
        typeof refund.id === "string" &&
        typeof refund.status === "string" &&
        typeof refund.refunded_at === "string",
    )
    .map((refund) => ({
      id: refund.id as string,
      amount: Number(refund.amount ?? 0),
      status: refund.status as string,
      refunded_at: refund.refunded_at as string,
    })),
});

// ===== Assignment screens =====

export type StripeAssignablePayment = {
  id: number;
  paid_at: string;
  amount: number;
  customer_name: string | null;
  items: Pick<StripePLItem, "line_no" | "product_id" | "price_id" | "name">[];
};

export type UnassignedProductGroup = {
  productId: string;
  itemName: string; // latest name seen
  // Prices seen for the product, for registering a price-level mapping.
  prices: { priceId: string; itemName: string }[];
  paymentCount: number;
  amount: number;
  lastPaidAt: string;
};

export type UnassignedPayment = {
  payment: StripeAssignablePayment;
  reason: StripeUnassignedReason;
};

// Unmapped items are grouped by product so one registration routes every payment of it; payments
// a mapping cannot fix (no items, an item without a product, conflicting targets) are listed one by one.
export const collectStripeUnassigned = (
  payments: readonly StripeAssignablePayment[],
  index: StripeMappingIndex,
): {
  productGroups: UnassignedProductGroup[];
  payments: UnassignedPayment[];
} => {
  const groups = new Map<string, UnassignedProductGroup>();
  const individual: UnassignedPayment[] = [];
  const byNewest = [...payments].sort(
    (a, b) => b.paid_at.localeCompare(a.paid_at) || b.id - a.id,
  );
  byNewest.forEach((payment) => {
    const resolution = resolveStripePayment(payment, index);
    if (resolution.status === "assigned") return;
    const unmapped = payment.items.filter(
      (item) => resolveStripeItem(item, index) === null,
    );
    if (
      resolution.reason !== "unmapped" ||
      unmapped.some((item) => item.product_id === null)
    ) {
      individual.push({ payment, reason: resolution.reason });
      return;
    }
    const counted = new Set<string>();
    unmapped.forEach((item) => {
      const productId = item.product_id!;
      const name = item.name.trim() || STRIPE_NO_ITEM_NAME;
      if (!groups.has(productId)) {
        groups.set(productId, {
          productId,
          itemName: name,
          prices: [],
          paymentCount: 0,
          amount: 0,
          lastPaidAt: payment.paid_at,
        });
      }
      const group = groups.get(productId)!;
      if (
        item.price_id !== null &&
        !group.prices.some((price) => price.priceId === item.price_id)
      ) {
        group.prices.push({ priceId: item.price_id, itemName: name });
      }
      if (!counted.has(productId)) {
        counted.add(productId);
        group.paymentCount += 1;
        group.amount += payment.amount;
      }
    });
  });
  return {
    productGroups: Array.from(groups.values()).sort((a, b) =>
      b.lastPaidAt.localeCompare(a.lastPaidAt),
    ),
    payments: individual,
  };
};
