// Service-role writes for Stripe ingestion (webhook route / backfill script). Bypasses RLS, so this
// module must never become a Server Action: no "use server" here, and only server code imports it.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/app/lib/database.types";
import {
  StripeDuplicatePaymentError,
  type StripePaymentRepository,
} from "../stripe/stripeEventProcessor";

type Client = SupabaseClient<Database>;

const STRIPE_ID_PATTERN = /^[A-Za-z0-9_]+$/;

export type StripeEventStatus = "processed" | "ignored" | "failed";

export type StripeEventLogRow = {
  id: string;
  type: string;
  livemode: boolean;
  stripe_created_at: string;
  status: StripeEventStatus;
  error_message: string | null;
};

const fail = (action: string, error: { message: string }): never => {
  throw new Error(`${action}に失敗しました: ${error.message}`);
};

export const createStripePaymentRepository = (
  supabase: Client,
): StripePaymentRepository => ({
  upsertPayment: async ({ payment, items }) => {
    const { data, error } = await supabase.rpc("upsert_stripe_payment", {
      p_payment: payment,
      p_items: items,
    });
    if (error?.code === "23505") {
      throw new StripeDuplicatePaymentError(
        `PaymentIntent ${payment.payment_intent_id} は別の決済として登録済みです（${payment.source_type} ${payment.source_id}）。`,
      );
    }
    if (error) fail("Stripe 決済の保存", error);
    return data as number;
  },

  findPaymentId: async ({ chargeId, paymentIntentId }) => {
    // Ids are interpolated into a PostgREST `or` filter, so accept only Stripe's id alphabet.
    const safe = (id: string | null) =>
      id && STRIPE_ID_PATTERN.test(id) ? id : null;
    const charge = safe(chargeId);
    const paymentIntent = safe(paymentIntentId);
    const filters = [
      charge ? `charge_id.eq.${charge}` : null,
      paymentIntent ? `payment_intent_id.eq.${paymentIntent}` : null,
    ].filter((f): f is string => f !== null);
    if (filters.length === 0) return null;
    const { data, error } = await supabase
      .from("stripe_payments")
      .select("id")
      .or(filters.join(","))
      .order("id")
      .limit(1);
    if (error) fail("Stripe 決済の検索", error);
    return data?.[0]?.id ?? null;
  },

  upsertRefund: async (paymentId, row) => {
    const { error } = await supabase
      .from("stripe_refunds")
      .upsert({ ...row, payment_id: paymentId }, { onConflict: "id" });
    if (error) fail("Stripe 返金の保存", error);
  },

  upsertDispute: async (paymentId, row) => {
    const { error } = await supabase
      .from("stripe_disputes")
      .upsert({ ...row, payment_id: paymentId }, { onConflict: "id" });
    if (error) fail("Stripe チャージバックの保存", error);
  },

  upsertPayout: async ({ payout, transactions }) => {
    const { error } = await supabase.rpc("upsert_stripe_payout", {
      p_payout: payout,
      p_transactions: transactions,
    });
    if (error) fail("Stripe 入金の保存", error);
  },
});

// Status of an already-received event, or null when it is new.
export const getStripeEventStatus = async (
  supabase: Client,
  eventId: string,
): Promise<StripeEventStatus | null> => {
  const { data, error } = await supabase
    .from("stripe_events")
    .select("status")
    .eq("id", eventId)
    .maybeSingle();
  if (error) fail("Stripe イベントの確認", error);
  return (data?.status as StripeEventStatus | undefined) ?? null;
};

export const recordStripeEvent = async (
  supabase: Client,
  row: StripeEventLogRow,
): Promise<void> => {
  const { error } = await supabase
    .from("stripe_events")
    .upsert(
      { ...row, processed_at: new Date().toISOString() },
      { onConflict: "id" },
    );
  if (error) fail("Stripe イベントの記録", error);
};
