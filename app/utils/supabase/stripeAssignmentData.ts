// Reads for the Stripe assignment screens (accounting / admin; RLS also limits them). No "use server":
// called from Server Components only.

import type { PostgrestError } from "@supabase/supabase-js";
import type {
  StripeAssignablePayment,
  StripeItemMappingRow,
  StripePaymentAssignmentRow,
} from "../stripeAssignment";
import { createServerSupabase } from "./clients";
import { fetchAllPages } from "./paging";

export type StripeMappingListRow = StripeItemMappingRow & {
  item_name: string;
  updated_at: string;
};

export type StripeAssignmentListRow = StripePaymentAssignmentRow & {
  stripe_payments: {
    paid_at: string;
    amount: number;
    customer_name: string | null;
  } | null;
};

export type StripeMatterOption = { id: number; title: string; team: string };

export type StripeRoutingData = {
  mappings: StripeMappingListRow[];
  assignments: StripeAssignmentListRow[];
  matters: StripeMatterOption[];
};

type Result<T> = { data: T | null; error: PostgrestError | null };

// Mappings, payment assignments and matter options: everything the screens need to resolve and edit.
export const getStripeRoutingData = async (): Promise<Result<StripeRoutingData>> => {
  const supabase = createServerSupabase();
  const [mappings, assignments, matters] = await Promise.all([
    fetchAllPages<StripeMappingListRow>((afterId, limit) =>
      supabase
        .from("stripe_item_mappings")
        .select(
          "id, product_id, price_id, item_name, team, matter_id, updated_at, matters(title, team)",
        )
        .gt("id", afterId)
        .order("id", { ascending: true })
        .limit(limit)
        .returns<StripeMappingListRow[]>(),
    ),
    fetchAllPages<StripeAssignmentListRow & { id: number }>((afterId, limit) =>
      supabase
        .from("stripe_payment_assignments")
        .select(
          "id:payment_id, payment_id, team, matter_id, matters(title, team), stripe_payments(paid_at, amount, customer_name)",
        )
        .gt("payment_id", afterId)
        .order("payment_id", { ascending: true })
        .limit(limit)
        .returns<(StripeAssignmentListRow & { id: number })[]>(),
    ),
    fetchAllPages<StripeMatterOption>((afterId, limit) =>
      supabase
        .from("matters")
        .select("id, title, team")
        .gt("id", afterId)
        .order("id", { ascending: true })
        .limit(limit),
    ),
  ]);
  const error = mappings.error ?? assignments.error ?? matters.error;
  if (error) {
    console.error("Stripe 決済の振り分けデータの取得に失敗しました:", error);
    return { data: null, error };
  }
  return {
    data: {
      mappings: mappings.data ?? [],
      assignments: assignments.data ?? [],
      matters: matters.data ?? [],
    },
    error: null,
  };
};

type PaymentWithItems = {
  id: number;
  paid_at: string;
  amount: number;
  customer_name: string | null;
  stripe_payment_items: StripeAssignablePayment["items"];
};

// Every payment with its items, for the unassigned list (all periods: an old unassigned payment
// still needs routing before its month can be trusted).
export const getStripeAssignablePayments = async (): Promise<
  Result<StripeAssignablePayment[]>
> => {
  const supabase = createServerSupabase();
  const { data, error } = await fetchAllPages<PaymentWithItems>(
    (afterId, limit) =>
      supabase
        .from("stripe_payments")
        .select(
          "id, paid_at, amount, customer_name, stripe_payment_items(line_no, product_id, price_id, name)",
        )
        .gt("id", afterId)
        .order("id", { ascending: true })
        .limit(limit)
        .returns<PaymentWithItems[]>(),
  );
  if (error) {
    console.error("Stripe 決済の取得に失敗しました:", error);
    return { data: null, error };
  }
  return {
    data: (data ?? []).map(({ stripe_payment_items, ...payment }) => ({
      ...payment,
      items: stripe_payment_items,
    })),
    error: null,
  };
};
