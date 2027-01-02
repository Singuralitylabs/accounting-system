// Reads for the statement import screen (accounting / admin; RLS also limits them). No "use server":
// called from Server Components only.

import type { PostgrestError } from "@supabase/supabase-js";
import { currentJstMonth } from "../formatter";
import {
  parseStatementMapping,
  type StatementEntryType,
  type StatementKind,
  type StatementMapping,
} from "../statementCsv";
import {
  buildSuggestions,
  findDuplicateWarnings,
  findKnownLineWarnings,
  statementHistoryStart,
  type InboxItem,
  type InboxReferences,
  type ManualEntry,
  type PastDecision,
  type Suggestion,
} from "../statementInbox";
import {
  buildLinkSuggestions,
  type LinkableCost,
  type LinkSuggestion,
} from "../statementRecurring";
import { createServerSupabase } from "./clients";
import { fetchAllPages } from "./paging";

type Result<T> = { data: T | null; error: PostgrestError | null };

export type StatementSource = {
  id: number;
  name: string;
  kind: StatementKind;
  paymentMethod: string;
  // null = the stored mapping cannot be used and has to be set again.
  mapping: StatementMapping | null;
};

export const getStatementSources = async (): Promise<
  Result<StatementSource[]>
> => {
  const { data, error } = await createServerSupabase()
    .from("statement_sources")
    .select("id, name, kind, payment_method, mapping")
    .order("id", { ascending: true });
  if (error) return { data: null, error };
  return {
    data: data.map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind as StatementKind,
      paymentMethod: row.payment_method,
      mapping: parseStatementMapping(row.mapping),
    })),
    error: null,
  };
};

type ItemRow = {
  id: number;
  import_id: number;
  source_id: number;
  entry_type: string;
  item_date: string;
  payee: string;
  amount: number;
  statement_sources: { name: string; kind: string; payment_method: string };
};

const ITEM_COLUMNS =
  "id, import_id, source_id, entry_type, item_date, payee, amount, statement_sources(name, kind, payment_method)";

const toInboxItem = (row: ItemRow): InboxItem => ({
  id: row.id,
  importId: row.import_id,
  sourceId: row.source_id,
  sourceName: row.statement_sources.name,
  sourceKind: row.statement_sources.kind as StatementKind,
  sourcePaymentMethod: row.statement_sources.payment_method,
  entryType: row.entry_type as StatementEntryType,
  itemDate: row.item_date,
  payee: row.payee,
  amount: row.amount,
});

const DAY_MS = 24 * 60 * 60 * 1000;
const shiftDays = (date: string, days: number): string =>
  new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);

type DecisionRow = {
  id: number;
  import_id: number;
  source_id: number;
  entry_type: string;
  item_date: string;
  payee: string;
  amount: number;
  tax_rate: number | null;
  updated_at: string;
  recurring_cost_id: number | null;
  recurring_month: string | null;
  extra_entries: PastDecision["entry"];
};

type RecurringCostRow = Pick<
  LinkableCost,
  "id" | "name" | "price" | "start_month" | "end_month" | "payment_cycle"
> & {
  profit_loss_adjustments: { target_month: string; adjustment_amount: number }[];
  statement_items: { recurring_month: string; payee: string }[];
};

const toMonth = (date: string): string => date.slice(0, 7);

const toLinkableCost = ({
  profit_loss_adjustments: adjustments,
  statement_items: lines,
  ...cost
}: RecurringCostRow): LinkableCost => ({
  ...cost,
  price: Number(cost.price),
  adjustments: adjustments.map((row) => ({
    month: toMonth(row.target_month),
    amount: Number(row.adjustment_amount),
  })),
  linkedLines: lines.map((row) => ({
    month: toMonth(row.recurring_month),
    payee: row.payee,
  })),
});

type References = Omit<InboxReferences, "recurringCosts"> & {
  recurringCosts: LinkableCost[];
};

const fetchReferences = async (
  items: InboxItem[],
): Promise<Result<References>> => {
  const supabase = createServerSupabase();
  const historyStart = statementHistoryStart(currentJstMonth());
  const dates = items.map((item) => item.itemDate).sort();
  // Covers every range findDuplicateWarnings looks at (up to 93 days back, 31 days ahead).
  const from = shiftDays(dates[0], -100);
  const to = shiftDays(dates[dates.length - 1], 40);
  const referenceStart = from < historyStart ? from : historyStart;
  const inRangeOrNull = (column: string) =>
    `and(${column}.gte.${from},${column}.lte.${to}),${column}.is.null`;

  const [
    decisions,
    manualEntries,
    costs,
    businesses,
    recurringCosts,
    payouts,
    sources,
  ] = await Promise.all([
    fetchAllPages<DecisionRow>((afterId, limit) =>
      supabase
        .from("statement_items")
        .select(
          "id, import_id, source_id, entry_type, item_date, payee, amount, tax_rate, updated_at, recurring_cost_id, recurring_month, extra_entries(category, description, billing_target, manager_id, team, payment_method, entry_date, billing_amount, expense_amount)",
        )
        .gte("item_date", referenceStart)
        .or(
          "extra_entry_id.not.is.null,recurring_cost_id.not.is.null,excluded_at.not.is.null",
        )
        .gt("id", afterId)
        .order("id", { ascending: true })
        .limit(limit)
        .returns<DecisionRow[]>(),
    ),
    fetchAllPages<ManualEntry & { statement_items: { id: number } | null }>(
      (afterId, limit) =>
        supabase
          .from("extra_entries")
          .select(
            "id, entry_type, category, description, billing_target, manager_id, team, payment_method, entry_date, billing_amount, expense_amount, statement_items(id)",
          )
          .gte("entry_date", referenceStart)
          .gt("id", afterId)
          .order("id", { ascending: true })
          .limit(limit)
          .returns<
            (ManualEntry & { statement_items: { id: number } | null })[]
          >(),
    ),
    fetchAllPages((afterId, limit) =>
      supabase
        .from("costs")
        .select("id, name, price, withholding, period, matters(title, start_date)")
        .or(inRangeOrNull("period"))
        .gt("id", afterId)
        .order("id", { ascending: true })
        .limit(limit),
    ),
    fetchAllPages((afterId, limit) =>
      supabase
        .from("business")
        .select(
          "id, name, amount, period_date, invoice_date, matters(title, start_date)",
        )
        .or(inRangeOrNull("period_date"))
        .gt("id", afterId)
        .order("id", { ascending: true })
        .limit(limit),
    ),
    fetchAllPages<RecurringCostRow>((afterId, limit) =>
      supabase
        .from("recurring_costs")
        .select(
          "id, name, price, start_month, end_month, payment_cycle, profit_loss_adjustments(target_month, adjustment_amount), statement_items(recurring_month, payee)",
        )
        .gt("id", afterId)
        .order("id", { ascending: true })
        .limit(limit)
        .returns<RecurringCostRow[]>(),
    ),
    supabase
      .from("stripe_payouts")
      .select("amount, arrival_at")
      .gte("arrival_at", from)
      .lte("arrival_at", to)
      .order("arrival_at", { ascending: true }),
    getStatementSources(),
  ]);

  const error =
    decisions.error ??
    manualEntries.error ??
    costs.error ??
    businesses.error ??
    recurringCosts.error ??
    payouts.error ??
    sources.error;
  if (error) return { data: null, error };

  return {
    data: {
      decisions: (decisions.data ?? []).map((row) => ({
        entryType: row.entry_type as StatementEntryType,
        sourceId: row.source_id,
        itemDate: row.item_date,
        payee: row.payee,
        amount: row.amount,
        taxRate: row.tax_rate,
        decidedAt: row.updated_at,
        entry: row.extra_entries,
        link:
          row.recurring_cost_id !== null && row.recurring_month !== null
            ? {
                recurringCostId: row.recurring_cost_id,
                month: toMonth(row.recurring_month),
              }
            : null,
      })),
      knownLines: [
        ...items.map((item) => ({ ...item, status: "pending" as const })),
        ...(decisions.data ?? []).map((row) => ({
          id: row.id,
          importId: row.import_id,
          sourceId: row.source_id,
          entryType: row.entry_type as StatementEntryType,
          itemDate: row.item_date,
          payee: row.payee,
          amount: row.amount,
          status:
            row.extra_entries || row.recurring_cost_id !== null
              ? ("registered" as const)
              : ("excluded" as const),
        })),
      ],
      manualEntries: (manualEntries.data ?? []).filter(
        (entry) => entry.statement_items === null,
      ),
      costs: (costs.data ?? []).map((row) => ({
        name: row.name,
        price: Number(row.price),
        withholding: row.withholding,
        date: row.period ?? row.matters.start_date,
        matterTitle: row.matters.title,
      })),
      businesses: (businesses.data ?? []).flatMap((row) =>
        row.amount === null
          ? []
          : [
              {
                name: row.name,
                amount: Number(row.amount),
                date:
                  row.period_date ?? row.invoice_date ?? row.matters.start_date,
                matterTitle: row.matters.title,
              },
            ],
      ),
      recurringCosts: (recurringCosts.data ?? []).map(toLinkableCost),
      stripePayouts: (payouts.data ?? []).map((row) => ({
        amount: row.amount,
        // Stripe's arrival date is midnight UTC of the bank date.
        date: row.arrival_at.slice(0, 10),
      })),
      cardSourceNames: (sources.data ?? [])
        .filter((source) => source.kind === "card")
        .map((source) => source.name),
    },
    error: null,
  };
};

export type InboxRow = {
  item: InboxItem;
  suggestion: Suggestion;
  warnings: string[];
  // null = no recurring cost looks like this line.
  link: LinkSuggestion | null;
  // Warnings that also apply when the line is linked instead of booked.
  linkWarnings: string[];
};

export type Inbox = { rows: InboxRow[]; recurringCosts: LinkableCost[] };

export const getStatementInbox = async (): Promise<Result<Inbox>> => {
  const supabase = createServerSupabase();
  const pending = await fetchAllPages<ItemRow>((afterId, limit) =>
    supabase
      .from("statement_items")
      .select(ITEM_COLUMNS)
      .is("extra_entry_id", null)
      .is("recurring_cost_id", null)
      .is("excluded_at", null)
      .gt("id", afterId)
      .order("id", { ascending: true })
      .limit(limit)
      .returns<ItemRow[]>(),
  );
  if (pending.error) return { data: null, error: pending.error };
  const items = (pending.data ?? []).map(toInboxItem);
  if (items.length === 0) {
    return { data: { rows: [], recurringCosts: [] }, error: null };
  }

  const references = await fetchReferences(items);
  if (!references.data) return { data: null, error: references.error };
  const { data } = references;
  const suggestions = buildSuggestions(items, data);
  const links = buildLinkSuggestions(items, data);
  return {
    data: {
      rows: items
        .sort((a, b) => a.itemDate.localeCompare(b.itemDate) || a.id - b.id)
        .map((item) => ({
          item,
          suggestion: suggestions.get(item.id)!,
          warnings: findDuplicateWarnings(item, data),
          link: links.get(item.id) ?? null,
          linkWarnings: findKnownLineWarnings(item, data),
        })),
      recurringCosts: data.recurringCosts,
    },
    error: null,
  };
};

export type DoneRow = {
  item: InboxItem;
  entry: {
    category: string;
    description: string;
    entry_date: string | null;
    team: string | null;
  } | null;
  link: {
    costName: string;
    month: string; // YYYY-MM
    // The month's actual amount is corrected; undoing the link leaves that.
    hasAdjustment: boolean;
  } | null;
  // Neither entry nor link = excluded.
};

type DoneItemRow = ItemRow & {
  recurring_month: string | null;
  extra_entries: DoneRow["entry"];
  recurring_costs: {
    name: string;
    profit_loss_adjustments: { target_month: string }[];
  } | null;
};

const DONE_LIST_LIMIT = 300;

// Newest registered and linked lines, and every excluded line, because this list is the only way back
// for those.
export const getDoneStatementItems = async (): Promise<Result<DoneRow[]>> => {
  const supabase = createServerSupabase();
  const [done, excluded] = await Promise.all([
    supabase
      .from("statement_items")
      .select(
        `${ITEM_COLUMNS}, recurring_month, extra_entries(category, description, entry_date, team), recurring_costs(name, profit_loss_adjustments(target_month))`,
      )
      .or("extra_entry_id.not.is.null,recurring_cost_id.not.is.null")
      .order("item_date", { ascending: false })
      .order("id", { ascending: false })
      .limit(DONE_LIST_LIMIT)
      .returns<DoneItemRow[]>(),
    fetchAllPages<ItemRow>((afterId, limit) =>
      supabase
        .from("statement_items")
        .select(ITEM_COLUMNS)
        .not("excluded_at", "is", null)
        .gt("id", afterId)
        .order("id", { ascending: true })
        .limit(limit)
        .returns<ItemRow[]>(),
    ),
  ]);
  const error = done.error ?? excluded.error;
  if (error) return { data: null, error };
  return {
    data: [
      ...(done.data ?? []).map((row) => ({
        item: toInboxItem(row),
        entry: row.extra_entries,
        link:
          row.recurring_costs && row.recurring_month
            ? {
                costName: row.recurring_costs.name,
                month: toMonth(row.recurring_month),
                hasAdjustment:
                  row.recurring_costs.profit_loss_adjustments.some(
                    ({ target_month }) => target_month === row.recurring_month,
                  ),
              }
            : null,
      })),
      ...(excluded.data ?? []).map((row) => ({
        item: toInboxItem(row),
        entry: null,
        link: null,
      })),
    ].sort(
      (a, b) =>
        b.item.itemDate.localeCompare(a.item.itemDate) || b.item.id - a.item.id,
    ),
    error: null,
  };
};

export type StatementImportRow = {
  id: number;
  file_name: string;
  imported_by_name: string;
  inserted_count: number;
  skipped_count: number;
  inserted_at: string;
  statement_sources: { name: string };
};

export const getStatementImports = async (): Promise<
  Result<StatementImportRow[]>
> =>
  createServerSupabase()
    .from("statement_imports")
    .select(
      "id, file_name, imported_by_name, inserted_count, skipped_count, inserted_at, statement_sources(name)",
    )
    .order("id", { ascending: false })
    .limit(100)
    .returns<StatementImportRow[]>();
