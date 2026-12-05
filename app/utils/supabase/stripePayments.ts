// Reads for the Stripe payment list. RLS returns rows only to accounting / admin. No "use server":
// called from the Server Component only.

import { isMonthKey } from "../formatter";
import { jstMonthRange, type StripePaymentListRow } from "../stripePayment";
import { createServerSupabase } from "./clients";
import { fetchAllPages } from "./paging";

export const getStripePaymentList = async (month: string) => {
  if (!isMonthKey(month)) {
    console.error(`Stripe 決済の対象月の形式が不正です: ${month}`);
    return {
      paymentList: null,
      error: { message: "対象月の形式が不正です。" },
    };
  }
  const supabase = createServerSupabase();
  const { start, endExclusive } = jstMonthRange(month);

  // Paged by id so max_rows (1000) never truncates a busy month; sorted for display afterwards.
  const { data, error } = await fetchAllPages<StripePaymentListRow>(
    (afterId, limit) =>
      supabase
        .from("stripe_payments")
        .select(
          "*, stripe_payment_items(*), stripe_refunds(*), stripe_disputes(*)",
        )
        .gte("paid_at", start)
        .lt("paid_at", endExclusive)
        .gt("id", afterId)
        .order("id")
        .limit(limit)
        .returns<StripePaymentListRow[]>(),
  );

  if (error) {
    console.error("Stripe 決済の取得に失敗しました:", error);
  }

  const paymentList = data
    ? [...data].sort(
        (a, b) => b.paid_at.localeCompare(a.paid_at) || b.id - a.id,
      )
    : null;
  return { paymentList, error };
};
