// Statement inbox: suggestions from past registrations, double-booking checks and validation
// (pure functions). Suggestions are rules over past data only; a person approves every line.

import type { StatementEntryType, StatementKind } from "./statementCsv";
import { normalizeCell } from "./statementCsv";
import { currentEntryCategory } from "./extraEntry";
import { addMonths } from "./formatter";

export const TAX_RATES = [10, 8, 0] as const;
export type TaxRate = (typeof TAX_RATES)[number];

export const TAX_RATE_LABELS: Record<TaxRate, string> = {
  10: "10%",
  8: "8%（軽減）",
  0: "対象外",
};

export const TAX_RATE_OPTIONS = TAX_RATES.map((rate) => ({
  value: String(rate),
  label: TAX_RATE_LABELS[rate],
}));

export const isTaxRate = (value: unknown): value is TaxRate =>
  (TAX_RATES as readonly unknown[]).includes(value);

// Statement lines do not show the rate, so an unknown payee starts from the standard one.
export const DEFAULT_TAX_RATE: TaxRate = 10;

// Tax = amount * rate / (100 + rate) with fractions of a yen dropped, the same rounding as the
// Stripe screens (consumptionTax). Refunds mirror the purchase.
export const taxExcludedAmount = (amount: number, rate: TaxRate): number => {
  const magnitude = Math.abs(amount);
  const tax = Math.floor((magnitude * rate) / (100 + rate));
  return Math.sign(amount) * (magnitude - tax);
};

// Bank statements have no long vowel mark and no small kana ("ｶ-ﾄﾞ", "ﾃﾞﾋﾞﾂﾄ"), so both spellings are
// brought to one form before comparing.
const SMALL_KANA = "ァィゥェォッャュョヮ";
const LARGE_KANA = "アイウエオツヤユヨワ";
const foldPayee = (payee: string): string =>
  normalizeCell(payee)
    .toUpperCase()
    .replace(/([ァ-ヶー])[-‐](?![0-9A-Z])/g, "$1ー")
    .replace(/[ァィゥェォッャュョヮ]/g, (kana) =>
      LARGE_KANA.charAt(SMALL_KANA.indexOf(kana)),
    );

// Key for "same payee": ignores spaces, symbols, case and digits (branch, terminal and reference
// numbers differ between visits). Falls back to the full text when nothing else is left.
// RegExp constructor: tsc rejects the u flag in a literal at this project's target.
const NON_LETTERS = new RegExp("\\P{L}", "gu");
export const payeeKey = (payee: string): string => {
  const text = foldPayee(payee);
  return text.replace(NON_LETTERS, "") || text;
};

export type InboxItem = {
  id: number;
  importId: number;
  sourceId: number;
  sourceName: string;
  sourceKind: StatementKind;
  sourcePaymentMethod: string;
  entryType: StatementEntryType;
  itemDate: string;
  payee: string;
  amount: number; // tax included
};

// What the user reviews and edits before approving.
export type InboxDraft = {
  category: string;
  entryDate: string | null;
  description: string;
  billingTarget: string | null;
  managerId: number | null;
  // null = organization-wide; undefined = not chosen yet (must be a deliberate choice).
  team: string | null | undefined;
  taxRate: TaxRate;
  netAmount: number | null; // tax excluded
  paymentMethod: string | null;
};

type PastEntry = {
  category: string;
  description: string;
  billing_target: string | null;
  manager_id: number;
  team: string | null;
  payment_method: string | null;
  entry_date: string | null;
};

// A past decision on a statement line. Neither entry nor link means it was excluded.
export type PastDecision = {
  sourceId: number;
  itemDate: string;
  entryType: StatementEntryType;
  payee: string;
  amount: number;
  taxRate: number | null;
  decidedAt: string;
  entry:
    | (PastEntry & {
        billing_amount: number | null;
        expense_amount: number | null;
      })
    | null;
  // month: "YYYY-MM"
  link: { recurringCostId: number; month: string } | null;
};

export type ManualEntry = PastEntry & {
  id: number;
  entry_type: string;
  billing_amount: number | null;
  expense_amount: number | null;
};

// A line imported from a statement, pending or not.
export type KnownLine = Pick<
  InboxItem,
  "id" | "importId" | "sourceId" | "entryType" | "itemDate" | "amount"
> & { payee: string; status: "pending" | "registered" | "excluded" };

export type InboxReferences = {
  decisions: PastDecision[];
  knownLines: KnownLine[];
  // extra_entries that do not come from a statement line.
  manualEntries: ManualEntry[];
  costs: {
    name: string;
    price: number;
    withholding: boolean;
    date: string | null; // payment due date, else the matter's start date
    matterTitle: string;
  }[];
  businesses: {
    name: string;
    amount: number;
    date: string | null;
    matterTitle: string;
  }[];
  recurringCosts: {
    name: string;
    price: number;
    start_month: string;
    end_month: string | null;
  }[];
  stripePayouts: { amount: number; date: string }[];
  cardSourceNames: string[];
};

export type Suggestion = {
  draft: InboxDraft;
  // past: the same payee was registered before. manual: a hand-entered entry has a matching
  // description. none: first time.
  basis: "past" | "manual" | "none";
  // The same payee was excluded last time.
  previouslyExcluded: boolean;
  // What the user has to check because the suggestion may be wrong there.
  checks: string[];
};

// Optional year, then "N月分" / "N月度". Not when it is the end of a date, a range or a list
// ("2026/3月分", "1〜3月分", "10・11月分").
// RegExp constructor: tsc rejects a lookbehind in a literal at this project's target.
const MONTH_LABEL = new RegExp(
  "(?<![0-9年〜～~\\-－/／・･、,，.])(?:([0-9]{1,4})年([ 　]*))?(0?[1-9]|1[0-2])月(分|度)",
);

// Anything that may tell a date or period: "12月末", "11 月", "2026年度", "3/21", "10.21〜11.20", "FY2026".
const DATE_TEXT =
  /[0-9〇一二三四五六七八九十]\s*[年月日]|[0-9]\s*[/／\-－.．〜～~]\s*[0-9]|(?:19|20)[0-9]{2}/;

// Moves a month label by the months between the two dates, so "11月分" of a December line stays one
// month behind. Only a single plain label is certain enough to rewrite; with any other date text the
// description is kept and needsCheck asks the user to look at it.
const shiftMonthInDescription = (
  description: string,
  from: string | null,
  to: string,
): { description: string; needsCheck: boolean } => {
  const monthIndex = (date: string) =>
    Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
  const shift = from ? monthIndex(to) - monthIndex(from) : null;
  const text = description.replace(/[０-９]/g, (digit) =>
    digit.normalize("NFKC"),
  );
  if (!DATE_TEXT.test(text)) return { description, needsCheck: false };
  const label = MONTH_LABEL.exec(text);
  const before = text.slice(0, label?.index);
  const after = label ? text.slice(label.index + label[0].length) : "";
  if (!shift || !label || DATE_TEXT.test(`${before} ${after}`)) {
    return { description, needsCheck: true };
  }
  const [, year, space, month, suffix] = label;
  const shifted = Number(month) - 1 + shift;
  const newYear = year
    ? `${Number(year) + Math.floor(shifted / 12)}年${space}`
    : "";
  const newMonth = (((shifted % 12) + 12) % 12) + 1;
  return {
    description: `${before}${newYear}${newMonth}月${suffix}${after}`,
    // Other intervals can come from a withdrawal moved past the month end by a holiday, where the
    // label should have moved less.
    needsCheck: shift !== 1 && shift !== 12,
  };
};

const MONTH_CHECK = "内容の月を確認してください";

const MIN_PARTIAL_MATCH = 4;

const decisionKey = (row: { entryType: string; payee: string }): string =>
  `${row.entryType}:${payeeKey(row.payee)}`;

const latestDecisions = (
  decisions: PastDecision[],
  keyOf: (decision: PastDecision) => string,
) => {
  const latest = new Map<string, PastDecision>();
  for (const decision of decisions) {
    const key = keyOf(decision);
    const current = latest.get(key);
    // Lines approved together share decidedAt; the newest line then counts as the latest.
    if (
      !current ||
      current.decidedAt < decision.decidedAt ||
      (current.decidedAt === decision.decidedAt &&
        current.itemDate <= decision.itemDate)
    ) {
      latest.set(key, decision);
    }
  }
  return latest;
};

// Newest first, with the match keys computed once: there can be thousands of lines to look up.
const indexManualEntries = (entries: ManualEntry[]) =>
  [...entries]
    .sort((a, b) => (b.entry_date ?? "").localeCompare(a.entry_date ?? ""))
    .map((entry) => ({
      entry,
      names: [entry.description, entry.billing_target ?? ""]
        .map(payeeKey)
        .filter((name) => name !== ""),
    }));

const findManualEntry = (
  item: InboxItem,
  index: ReturnType<typeof indexManualEntries>,
): ManualEntry | undefined => {
  const key = payeeKey(item.payee);
  return index.find(
    ({ entry, names }) =>
      entry.entry_type === item.entryType &&
      names.some(
        (name) =>
          name === key ||
          (name.length >= MIN_PARTIAL_MATCH && key.includes(name)),
      ),
  )?.entry;
};

// The amount the user registered was not the plain calculation (mixed rates, only a part booked), so it
// cannot be derived for the next line.
const isAmountAdjusted = ({
  entryType,
  amount,
  taxRate,
  entry,
}: PastDecision): boolean => {
  if (!entry) return false;
  const booked =
    entryType === "expense" ? entry.expense_amount : entry.billing_amount;
  return (
    !isTaxRate(taxRate) || Number(booked) !== taxExcludedAmount(amount, taxRate)
  );
};

export const buildSuggestions = (
  items: InboxItem[],
  references: Pick<InboxReferences, "decisions" | "manualEntries">,
): Map<number, Suggestion> => {
  // A payee can bill a recurring cost and other things; the draft of an entry follows the latter.
  const latest = latestDecisions(
    references.decisions.filter((decision) => !decision.link),
    decisionKey,
  );
  const latestOfAll = latestDecisions(references.decisions, decisionKey);
  const manualEntries = indexManualEntries(references.manualEntries);
  // The same payee can also be paid from another card or account, so the payment method follows the
  // source.
  const latestInSource = latestDecisions(
    references.decisions.filter((decision) => decision.entry !== null),
    (decision) => `${decision.sourceId}:${decisionKey(decision)}`,
  );
  const suggestions = new Map<number, Suggestion>(
    items.map((item) => {
      const decision = latest.get(decisionKey(item));
      const manual = decision
        ? undefined
        : findManualEntry(item, manualEntries);
      const past = decision?.entry ?? manual ?? null;
      const taxRate =
        decision && isTaxRate(decision.taxRate)
          ? decision.taxRate
          : DEFAULT_TAX_RATE;
      const isExpense = item.entryType === "expense";
      const { description, needsCheck } = past
        ? shiftMonthInDescription(
            past.description,
            // The entry may have been booked in another month than its statement line.
            decision?.itemDate ?? past.entry_date,
            item.itemDate,
          )
        : { description: item.payee, needsCheck: false };
      const draft: InboxDraft = {
        category: past
          ? currentEntryCategory(item.entryType, past.category)
          : "",
        entryDate: item.itemDate,
        description,
        billingTarget: isExpense
          ? null
          : past
            ? past.billing_target
            : item.payee,
        managerId: past?.manager_id ?? null,
        team: past ? past.team : undefined,
        taxRate,
        netAmount: taxExcludedAmount(item.amount, taxRate),
        paymentMethod: isExpense
          ? (latestInSource.get(`${item.sourceId}:${decisionKey(item)}`)?.entry
              ?.payment_method ?? item.sourcePaymentMethod)
          : null,
      };
      return [
        item.id,
        {
          draft,
          basis: decision?.entry ? "past" : manual ? "manual" : "none",
          previouslyExcluded: !!decision && !decision.entry,
          checks: [
            ...(latestOfAll.get(decisionKey(item))?.link
              ? ["前回は定期費用に結び付けた支払先です"]
              : []),
            ...(needsCheck ? [MONTH_CHECK] : []),
            ...(decision && isAmountAdjusted(decision)
              ? ["前回は税別の金額を直しています。金額を確認してください"]
              : []),
            ...(decision?.entry &&
            decision.entry.entry_date?.slice(0, 7) !==
              decision.itemDate.slice(0, 7)
              ? ["前回は計上月を変えています。計上日を確認してください"]
              : []),
          ],
        },
      ];
    }),
  );

  // Once the month of one line is in doubt, so is that of every later line of the same payee.
  const doubtful = new Set<string>();
  [...items]
    .sort((a, b) => a.itemDate.localeCompare(b.itemDate))
    .forEach((item) => {
      const { checks } = suggestions.get(item.id)!;
      const key = decisionKey(item);
      if (checks.includes(MONTH_CHECK)) doubtful.add(key);
      else if (doubtful.has(key)) checks.unshift(MONTH_CHECK);
    });
  return suggestions;
};

// ===== Double-booking checks =====

const DAY_MS = 24 * 60 * 60 * 1000;
const daysBetween = (from: string, to: string): number =>
  (Date.parse(to) - Date.parse(from)) / DAY_MS;

// The rate at which a booked (tax-excluded) amount gives the statement (tax-included) amount.
export const matchingTaxRate = (
  statementAmount: number,
  booked: number,
  rates: readonly TaxRate[] = TAX_RATES,
  withholding = false,
): TaxRate | null =>
  rates.find((rate) => {
    const gross = booked + Math.trunc((booked * rate) / 100);
    // 10.21% of the tax-excluded amount is withheld from the transfer.
    const paid = withholding ? gross - Math.floor(booked * 0.1021) : gross;
    // 1 yen tolerance: rounding of the tax differs between issuers.
    return Math.abs(paid - statementAmount) <= 1;
  }) ?? null;

const isSameAmount = (
  statementAmount: number,
  booked: number,
  withholding = false,
): boolean =>
  matchingTaxRate(statementAmount, booked, TAX_RATES, withholding) !== null;

// Payments lag the booked date by up to about 3 months and can precede the due date a little.
const isNearBookedDate = (bookedDate: string | null, itemDate: string) => {
  if (!bookedDate) return false;
  const days = daysBetween(bookedDate, itemDate);
  return days >= -31 && days <= 93;
};

// Written as foldPayee returns them (no small kana).
const CARD_PAYMENT =
  /カード|CARD|JCB|ジエーシービー|VISA|AMEX|アメツクス|セゾン|ニコス/;
// The bare word is how banks print an ATM withdrawal with the cash card (compared as payeeKey).
const CASH_CARD = /^(キヤツシユ)?カード$/;
// Debit purchases name the brand but are real expenses.
const DEBIT = /デビツト|DEBIT/;

// The same line imported another time. Matters for a link to a recurring cost as well.
export const findKnownLineWarnings = (
  item: InboxItem,
  references: Pick<InboxReferences, "knownLines">,
): string[] => {
  const key = payeeKey(item.payee);
  // The DB skips lines already imported, but not when their text reads differently (the columns were
  // mapped again, or the issuer changed the wording) or came through another source (one card registered
  // twice, a debit card and its bank account; there the payee has to match too). Lines of one file are never duplicates.
  const known = references.knownLines.find(
    (line) =>
      line.amount === item.amount &&
      line.itemDate === item.itemDate &&
      line.entryType === item.entryType &&
      line.importId !== item.importId &&
      // Of two pending lines, only the later import is suspect.
      (line.status !== "pending" || line.importId < item.importId) &&
      // Last, because payeeKey is slow and this runs for every pair of lines.
      (line.sourceId === item.sourceId || payeeKey(line.payee) === key),
  );
  if (!known) return [];
  const status = {
    pending: "承認待ち",
    registered: "承認済み",
    excluded: "対象外",
  }[known.status];
  return [
    `別の回に取り込んだ明細「${known.payee}」（${status}）と日付・金額が一致します`,
  ];
};

export const findDuplicateWarnings = (
  item: InboxItem,
  references: Omit<InboxReferences, "decisions">,
): string[] => {
  const warnings = findKnownLineWarnings(item, references);
  const isExpense = item.entryType === "expense";
  const text = foldPayee(item.payee);
  const key = payeeKey(item.payee);

  if (item.sourceKind === "bank" && isExpense && !DEBIT.test(text)) {
    const isCardSource = references.cardSourceNames.some((name) => {
      const cardKey = payeeKey(name);
      return cardKey.length >= 2 && key.includes(cardKey);
    });
    if (isCardSource || (CARD_PAYMENT.test(text) && !CASH_CARD.test(key))) {
      warnings.push(
        "カードの引き落としの可能性があります（カードの明細と二重になります）",
      );
    }
  }

  if (!isExpense) {
    const isPayout = references.stripePayouts.some(
      (payout) =>
        payout.amount === item.amount &&
        Math.abs(daysBetween(payout.date, item.itemDate)) <= 5,
    );
    if (isPayout || /STRIPE|ストライプ/.test(text)) {
      warnings.push("Stripe の入金の可能性があります");
    }
    const business = references.businesses.find(
      (row) =>
        isNearBookedDate(row.date, item.itemDate) &&
        isSameAmount(item.amount, row.amount),
    );
    if (business) {
      warnings.push(
        `案件「${business.matterTitle}」の売上（${business.name}）と金額が一致します`,
      );
    }
  } else {
    const cost = references.costs.find(
      (row) =>
        isNearBookedDate(row.date, item.itemDate) &&
        isSameAmount(item.amount, row.price, row.withholding),
    );
    if (cost) {
      warnings.push(
        `案件「${cost.matterTitle}」の費用（${cost.name}）と金額が一致します`,
      );
    }
    const recurring = references.recurringCosts.find((row) => {
      const month = item.itemDate.slice(0, 7);
      if (
        month < row.start_month.slice(0, 7) ||
        (row.end_month && month > row.end_month.slice(0, 7))
      ) {
        return false;
      }
      const name = payeeKey(row.name);
      return (
        isSameAmount(item.amount, row.price) ||
        (name.length >= 3 && key.includes(name))
      );
    });
    if (recurring) {
      warnings.push(
        `定期費用「${recurring.name}」として計上済みの可能性があります`,
      );
    }
  }

  const manual = references.manualEntries.find((entry) => {
    if (entry.entry_type !== item.entryType || !entry.entry_date) return false;
    const booked = isExpense ? entry.expense_amount : entry.billing_amount;
    return (
      booked !== null &&
      (entry.entry_date.slice(0, 7) === item.itemDate.slice(0, 7) ||
        Math.abs(daysBetween(entry.entry_date, item.itemDate)) <= 10) &&
      isSameAmount(item.amount, booked)
    );
  });
  if (manual) {
    warnings.push(
      `経理追加収支「${manual.description}」と金額が一致します（登録済みの可能性があります）`,
    );
  }
  return warnings;
};

// ===== Approval =====

// null = can be registered.
export const validateDraft = (
  item: Pick<InboxItem, "entryType" | "amount">,
  draft: InboxDraft,
): string | null => {
  if (draft.description.trim() === "") return "内容を入力してください";
  if (!draft.category) return "分類を選択してください";
  if (draft.team === undefined) return "チームを選択してください";
  if (!draft.managerId) return "責任者を選択してください";
  if (!draft.entryDate) return "計上日を選択してください";
  if (!draft.netAmount) return "税別の金額を入力してください";
  if (
    Math.sign(draft.netAmount) !== Math.sign(item.amount) ||
    Math.abs(draft.netAmount) > Math.abs(item.amount)
  ) {
    return "税別の金額が明細の金額を超えています";
  }
  if (item.entryType === "expense" && !draft.paymentMethod) {
    return "決済方法を選択してください";
  }
  return null;
};

export type StatementRegistration = {
  item_id: number;
  tax_rate: TaxRate;
  entry_type: StatementEntryType;
  category: string;
  entry_date: string;
  description: string;
  billing_target: string | null;
  manager_id: number;
  team: string | null;
  billing_amount: number | null;
  expense_amount: number | null;
  payment_method: string | null;
};

// Call only for drafts that pass validateDraft.
export const toRegistration = (
  item: Pick<InboxItem, "id" | "entryType">,
  draft: InboxDraft,
): StatementRegistration => {
  const isExpense = item.entryType === "expense";
  return {
    item_id: item.id,
    tax_rate: draft.taxRate,
    entry_type: item.entryType,
    category: draft.category,
    entry_date: draft.entryDate as string,
    description: draft.description.trim(),
    billing_target: isExpense ? null : draft.billingTarget?.trim() || null,
    manager_id: draft.managerId as number,
    team: draft.team ?? null,
    billing_amount: isExpense ? null : draft.netAmount,
    expense_amount: isExpense ? draft.netAmount : null,
    payment_method: isExpense ? draft.paymentMethod : null,
  };
};

export const STATEMENT_TABS = [
  { value: "inbox", label: "取り込み箱" },
  { value: "done", label: "処理済み" },
  { value: "history", label: "取り込み履歴" },
] as const;
export type StatementTab = (typeof STATEMENT_TABS)[number]["value"];

export const resolveStatementTab = (
  value: string | null | undefined,
): StatementTab =>
  STATEMENT_TABS.find((tab) => tab.value === value)?.value ?? "inbox";

// Past data used for suggestions and shown in the done tab: long enough to see a yearly payment twice.
const HISTORY_MONTHS = 15;
export const statementHistoryStart = (currentMonth: string): string =>
  `${addMonths(currentMonth, -HISTORY_MONTHS)}-01`;
