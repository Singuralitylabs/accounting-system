// Linking statement lines to the recurring cost payment they belong to (pure functions). The P&L
// already holds the recurring cost, so a link adds nothing to it unless the user also asks to set the
// month's actual amount to the line.

import { addMonths, formatDateToJp, formatMonthLabel } from "./formatter";
import { isRecurringCostChargedInMonth, monthDiff } from "./profitLossLogic";
import {
  DEFAULT_TAX_RATE,
  isTaxRate,
  matchingTaxRate,
  payeeKey,
  taxExcludedAmount,
  type InboxItem,
  type PastDecision,
  type TaxRate,
} from "./statementInbox";

// Months are "YYYY-MM".
export type LinkableCost = {
  id: number;
  name: string;
  price: number; // tax excluded
  start_month: string;
  end_month: string | null;
  payment_cycle: string;
  // Corrections of a month's actual amount already in the P&L.
  adjustments: { month: string; amount: number }[];
  linkedLines: { month: string; payee: string }[];
};

// What the user reviews and edits before approving.
export type LinkDraft = {
  recurringCostId: number | null;
  month: string | null;
  taxRate: TaxRate;
  // Set the month's actual amount to the line.
  adjustActual: boolean;
};

export type LinkSuggestion = {
  recurringCostId: number;
  month: string;
  taxRate: TaxRate;
  // past: linked last time for the same payee. name / amount: looks like this cost.
  basis: "past" | "name" | "amount";
  // Same cost as last time, same amount, and the payment month right after the last linked one.
  isReady: boolean;
  needsMonthCheck: boolean;
};

// Only a payment settles a recurring cost; income and refunds do not (also a DB constraint).
export const canLink = (item: Pick<InboxItem, "entryType" | "amount">) =>
  item.entryType === "expense" && item.amount > 0;

const YEAR = 12;

// Payment months within a year of the line, oldest first.
export const paymentMonthsAround = (
  cost: LinkableCost,
  itemDate: string,
): string[] =>
  Array.from({ length: YEAR * 2 + 1 }, (_, index) =>
    addMonths(itemDate.slice(0, 7), index - YEAR),
  ).filter((month) => isRecurringCostChargedInMonth(cost, month));

// Of two equally near months the earlier one: payments rather come late than early.
export const nearestPaymentMonth = (
  cost: LinkableCost,
  itemDate: string,
): string | null => {
  const distance = (month: string) => Math.abs(monthDiff(itemDate, month));
  return paymentMonthsAround(cost, itemDate).reduce<string | null>(
    (nearest, month) =>
      nearest === null || distance(month) < distance(nearest) ? month : nearest,
    null,
  );
};

// The cost of the month including a corrected actual amount. Equals the P&L except in a closed month
// whose master was changed afterwards.
export const bookedAmount = (cost: LinkableCost, month: string): number =>
  cost.price +
  (cost.adjustments.find((row) => row.month === month)?.amount ?? 0);

// Tax-excluded line amount minus the booked amount. 0 when they only differ by the rounding of the tax.
export const linkDifference = (
  amount: number,
  taxRate: TaxRate,
  booked: number,
): number =>
  matchingTaxRate(amount, booked, [taxRate]) === null
    ? taxExcludedAmount(amount, taxRate) - booked
    : 0;

const nextPaymentMonth = (
  cost: LinkableCost,
  month: string,
): string | undefined =>
  paymentMonthsAround(cost, `${month}-01`).find((value) => value > month);

const isNewer = (a: PastDecision, b: PastDecision) =>
  a.decidedAt === b.decidedAt
    ? a.itemDate > b.itemDate
    : a.decidedAt > b.decidedAt;

export const buildLinkSuggestions = (
  items: InboxItem[],
  {
    decisions,
    recurringCosts,
  }: { decisions: PastDecision[]; recurringCosts: LinkableCost[] },
): Map<number, LinkSuggestion> => {
  const costById = new Map(recurringCosts.map((cost) => [cost.id, cost]));
  const pastByPayee = new Map<string, PastDecision[]>();
  decisions
    .filter((decision) => decision.entryType === "expense")
    .sort((a, b) => (isNewer(a, b) ? -1 : 1))
    .forEach((decision) => {
      const key = payeeKey(decision.payee);
      pastByPayee.set(key, [...(pastByPayee.get(key) ?? []), decision]);
    });
  const costNames = recurringCosts.map((cost) => ({
    cost,
    name: payeeKey(cost.name),
  }));
  const linkedMonths = (): Map<number, string[]> =>
    new Map(
      recurringCosts.map((cost) => [
        cost.id,
        cost.linkedLines.map(({ month }) => month),
      ]),
    );
  // Linked months plus those of earlier lines in `items`. settled takes only the certain ones, because
  // the next month follows from it; taken is every month some line already has a claim to.
  const settledMonths = linkedMonths();
  const takenMonths = linkedMonths();

  const suggestFromPast = (
    item: InboxItem,
    past: PastDecision[],
  ): LinkSuggestion | null => {
    const costIds = new Set<number>();
    const candidates = past.flatMap(({ link, itemDate, taxRate }) => {
      const cost = link && costById.get(link.recurringCostId);
      if (!link || !cost || costIds.has(cost.id)) return [];
      costIds.add(cost.id);
      // Paid in the following month last time: probably again.
      const shifted = addMonths(
        item.itemDate.slice(0, 7),
        monthDiff(itemDate, link.month),
      );
      const month = isRecurringCostChargedInMonth(cost, shifted)
        ? shifted
        : nearestPaymentMonth(cost, item.itemDate);
      if (!month) return [];
      const pastRate = isTaxRate(taxRate) ? taxRate : DEFAULT_TAX_RATE;
      const booked = bookedAmount(cost, month);
      const matchedRate =
        matchingTaxRate(item.amount, booked, [pastRate]) ??
        matchingTaxRate(item.amount, booked);
      return [{ cost, month, pastRate, matchedRate }];
    });
    // One payee can bill several costs, so the amount decides first. Without a match, the payee has to
    // have been linked the last time.
    const found =
      candidates.find(({ matchedRate }) => matchedRate !== null) ??
      (past[0]?.link ? candidates[0] : undefined);
    if (!found) return null;
    const { cost, month, pastRate, matchedRate } = found;
    const lastLinked = [...(settledMonths.get(cost.id) ?? [])].sort().pop();
    const isNextMonth =
      !!lastLinked && nextPaymentMonth(cost, lastLinked) === month;
    return {
      recurringCostId: cost.id,
      month,
      taxRate: matchedRate ?? pastRate,
      basis: "past",
      isReady: matchedRate !== null && isNextMonth,
      needsMonthCheck: !isNextMonth,
    };
  };

  const suggestFromMaster = (item: InboxItem): LinkSuggestion | null => {
    const key = payeeKey(item.payee);
    const candidates = costNames.flatMap(({ cost, name }) => {
      const month = nearestPaymentMonth(cost, item.itemDate);
      if (!month || Math.abs(monthDiff(item.itemDate, month)) > 1) return [];
      return [
        {
          cost,
          month,
          hasName: name.length >= 3 && key.includes(name),
          rate: matchingTaxRate(item.amount, bookedAmount(cost, month)),
        },
      ];
    });
    const named = candidates.filter(({ hasName }) => hasName);
    const found =
      named.find(({ rate }) => rate !== null) ??
      named[0] ??
      // An equal amount alone is no sign of a second payment of a settled month.
      candidates.find(
        ({ cost, month, rate }) =>
          rate !== null && !takenMonths.get(cost.id)?.includes(month),
      );
    if (!found) return null;
    return {
      recurringCostId: found.cost.id,
      month: found.month,
      taxRate: found.rate ?? DEFAULT_TAX_RATE,
      basis: found.hasName ? "name" : "amount",
      isReady: false,
      needsMonthCheck: false,
    };
  };

  const suggestions = new Map<number, LinkSuggestion>();
  items
    .filter(canLink)
    .sort((a, b) => a.itemDate.localeCompare(b.itemDate) || a.id - b.id)
    .forEach((item) => {
      const past = pastByPayee.get(payeeKey(item.payee)) ?? [];
      const suggestion =
        suggestFromPast(item, past) ??
        // The payee was booked as an extra entry last time: the user decided it is another payment.
        (past[0]?.entry ? null : suggestFromMaster(item));
      if (!suggestion) return;
      suggestions.set(item.id, suggestion);
      const { recurringCostId, month, isReady } = suggestion;
      takenMonths.get(recurringCostId)?.push(month);
      if (isReady) settledMonths.get(recurringCostId)?.push(month);
    });
  return suggestions;
};

// ===== Approval =====

export const linkKey = (recurringCostId: number, month: string): string =>
  `${recurringCostId}:${month}`;

// null = can be linked. claimedKeys: months taken by other lines about to be approved.
export const validateLink = (
  draft: LinkDraft,
  cost: LinkableCost | undefined,
  claimedKeys: ReadonlySet<string>,
): string | null => {
  if (!cost) return "定期費用を選択してください";
  if (!draft.month) return "対象月を選択してください";
  const linked = cost.linkedLines.find(({ month }) => month === draft.month);
  if (linked) {
    return `${formatMonthLabel(draft.month)}分は明細「${linked.payee}」と結び付け済みです（二重払いの可能性があります）`;
  }
  if (claimedKeys.has(linkKey(cost.id, draft.month))) {
    return `${formatMonthLabel(draft.month)}分の明細がほかにも選択されています（二重払いの可能性があります）`;
  }
  return null;
};

export type StatementLink = {
  item_id: number;
  tax_rate: TaxRate;
  recurring_cost_id: number;
  recurring_month: string; // first of the month
  // null = leave the month's actual amount as it is.
  actual_amount: number | null;
  reason: string;
};

// Call only for drafts that pass validateLink.
export const toStatementLink = (
  item: Pick<InboxItem, "id" | "payee" | "itemDate" | "amount">,
  draft: LinkDraft,
): StatementLink => ({
  item_id: item.id,
  tax_rate: draft.taxRate,
  recurring_cost_id: draft.recurringCostId as number,
  recurring_month: `${draft.month}-01`,
  actual_amount: draft.adjustActual
    ? taxExcludedAmount(item.amount, draft.taxRate)
    : null,
  reason: `明細「${item.payee}」（${formatDateToJp(item.itemDate)}）に合わせて修正`,
});
