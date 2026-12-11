// Reads for the Stripe payout tab. RLS returns rows only to accounting / admin. No "use server":
// called from the Server Component only.

import type { PostgrestError } from "@supabase/supabase-js";
import { isMonthKey } from "../formatter";
import { jstMonthRange } from "../stripePayment";
import type {
  StripePayoutLinkedPayment,
  StripePayoutListRow,
  StripePayoutTransactionRow,
} from "../stripePayout";
import { createServerSupabase } from "./clients";
import { PAGE_SIZE } from "./paging";

type Supabase = ReturnType<typeof createServerSupabase>;
type Result<T> = { data: T | null; error: PostgrestError | null };

// Keyset paging over a text primary key, for the same max_rows reason as fetchAllPages.
const fetchAllTransactions = async (
  supabase: Supabase,
  payoutIds: string[],
): Promise<Result<StripePayoutTransactionRow[]>> => {
  const rows: StripePayoutTransactionRow[] = [];
  let afterId = "";
  for (;;) {
    const { data, error } = await supabase
      .from("stripe_payout_transactions")
      .select("*")
      .in("payout_id", payoutIds)
      .gt("id", afterId)
      .order("id")
      .limit(PAGE_SIZE);
    if (error) return { data: null, error };
    rows.push(...data);
    if (data.length < PAGE_SIZE) return { data: rows, error: null };
    afterId = data[data.length - 1].id;
  }
};

const LINK_CHUNK_SIZE = 100;

// Payments the transactions belong to, matched by charge or PaymentIntent (an invoice paid in several
// parts stores only its first charge). Chunked to keep the URL short; one id matches at most a few rows.
const fetchLinkedPayments = async (
  supabase: Supabase,
  transactions: StripePayoutTransactionRow[],
): Promise<Result<StripePayoutLinkedPayment[]>> => {
  const unique = (values: (string | null)[]) =>
    Array.from(new Set(values.filter((v): v is string => !!v)));
  const queries: { column: "charge_id" | "payment_intent_id"; ids: string[] }[] =
    [];
  const pushChunks = (
    column: "charge_id" | "payment_intent_id",
    ids: string[],
  ) => {
    for (let i = 0; i < ids.length; i += LINK_CHUNK_SIZE) {
      queries.push({ column, ids: ids.slice(i, i + LINK_CHUNK_SIZE) });
    }
  };
  pushChunks("charge_id", unique(transactions.map((t) => t.charge_id)));
  pushChunks(
    "payment_intent_id",
    unique(transactions.map((t) => t.payment_intent_id)),
  );
  const results = await Promise.all(
    queries.map(({ column, ids }) =>
      supabase
        .from("stripe_payments")
        .select(
          "id, charge_id, payment_intent_id, customer_name, stripe_payment_items(line_no, name)",
        )
        .in(column, ids)
        .returns<StripePayoutLinkedPayment[]>(),
    ),
  );
  const byId = new Map<number, StripePayoutLinkedPayment>();
  for (const { data, error } of results) {
    if (error) return { data: null, error };
    (data ?? []).forEach((payment) => byId.set(payment.id, payment));
  }
  return { data: Array.from(byId.values()), error: null };
};

export const getStripePayoutList = async (month: string) => {
  if (!isMonthKey(month)) {
    console.error(`Stripe 入金の対象月の形式が不正です: ${month}`);
    return {
      data: null,
      error: { message: "対象月の形式が不正です。" },
    };
  }
  const supabase = createServerSupabase();
  const { start, endExclusive } = jstMonthRange(month);

  // A month has a handful of payouts at most, far below max_rows.
  const payouts = await supabase
    .from("stripe_payouts")
    .select("*")
    .gte("arrival_at", start)
    .lt("arrival_at", endExclusive)
    .order("arrival_at", { ascending: false })
    .order("id", { ascending: false });
  if (payouts.error) {
    console.error("Stripe 入金の取得に失敗しました:", payouts.error);
    return { data: null, error: payouts.error };
  }

  const transactions =
    payouts.data.length > 0
      ? await fetchAllTransactions(
          supabase,
          payouts.data.map((p) => p.id),
        )
      : { data: [], error: null };
  if (transactions.error || !transactions.data) {
    console.error("Stripe 入金の内訳の取得に失敗しました:", transactions.error);
    return { data: null, error: transactions.error };
  }

  const linked = await fetchLinkedPayments(supabase, transactions.data);
  if (linked.error || !linked.data) {
    console.error("入金の内訳に対応する決済の取得に失敗しました:", linked.error);
    return { data: null, error: linked.error };
  }

  const byPayout = new Map<string, StripePayoutTransactionRow[]>();
  transactions.data.forEach((t) =>
    byPayout.set(t.payout_id, [...(byPayout.get(t.payout_id) ?? []), t]),
  );
  const payoutList: StripePayoutListRow[] = payouts.data.map((payout) => ({
    ...payout,
    // Oldest first, like a bank statement.
    transactions: (byPayout.get(payout.id) ?? []).sort(
      (a, b) =>
        a.transacted_at.localeCompare(b.transacted_at) ||
        a.id.localeCompare(b.id),
    ),
  }));
  return {
    data: { payouts: payoutList, linkedPayments: linked.data },
    error: null,
  };
};
