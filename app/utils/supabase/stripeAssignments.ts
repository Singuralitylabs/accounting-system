"use server";

// Writes for Stripe team / matter routing (stripe_item_mappings / stripe_payment_assignments).
// RLS also limits writes to accounting / admin; the role check here gives a clear message first.

import { AccessFailure } from "../../types/types";
import { STRIPE_ASSIGNMENT_WRITE_CLASSES } from "../permissions";
import { normalizeStripeAssignmentInput } from "../stripeAssignment";
import { createServerSupabase } from "./clients";
import { UNIQUE_VIOLATION } from "./errorCodes";
import { getSelectOptions } from "./selectOptions";
import { getAuthorizedViewer } from "./viewerAccess";

export type StripeAssignmentWriteResult = { error?: AccessFailure };

const SUBJECT = "Stripe 決済の振り分け";
const FOREIGN_KEY_VIOLATION = "23503";

const isPositiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const authorize = () =>
  getAuthorizedViewer(
    STRIPE_ASSIGNMENT_WRITE_CLASSES,
    SUBJECT,
    `${SUBJECT}の編集権限がありません。`,
  );

const failure = (message: string): StripeAssignmentWriteResult => ({
  error: { kind: "fetchFailed", message },
});

const invalid = (message: string): StripeAssignmentWriteResult => ({
  error: { kind: "validationFailed", message },
});

type Supabase = ReturnType<typeof createServerSupabase>;

// Team must be an active option (or the row's stored team, so a row whose team was later
// deactivated stays editable), and a matter must belong to that team: otherwise the P&L would
// put the revenue under one team while the matter detail shows another.
const validateTarget = async (
  supabase: Supabase,
  team: string,
  matterId: number | null,
  storedTeam: string | null,
): Promise<StripeAssignmentWriteResult | null> => {
  if (matterId !== null) {
    const { data, error } = await supabase
      .from("matters")
      .select("team")
      .eq("id", matterId)
      .maybeSingle();
    if (error) {
      console.error("案件の取得に失敗しました:", error);
      return failure("案件の取得に失敗しました。");
    }
    if (!data) {
      return invalid("選択した案件が見つかりません。画面を再読み込みしてください。");
    }
    if (data.team !== team) {
      return invalid("案件のチームと振り分け先のチームが一致しません。");
    }
    return null;
  }
  if (storedTeam !== null && storedTeam === team) return null;
  const { options, error } = await getSelectOptions("team");
  if (error) {
    console.error("チームの選択肢の取得に失敗しました:", error);
    return failure("チームの選択肢の取得に失敗しました。");
  }
  return options.some((option) => option.value === team)
    ? null
    : invalid("チームを選択してください。");
};

const STALE_ROW_MESSAGE =
  "対象の振り分けが見つかりません。画面を再読み込みしてください。";

export type SaveStripeItemMappingInput = {
  id?: number; // set = update that row
  productId: string;
  priceId: string | null;
  itemName: string;
  team: string;
  matterId: number | null;
};

export const saveStripeItemMapping = async (
  input: SaveStripeItemMappingInput,
): Promise<StripeAssignmentWriteResult> => {
  const { profileInfo, error } = await authorize();
  if (!profileInfo) return { error };

  if (input.id !== undefined && !isPositiveId(input.id)) {
    return invalid("振り分け表の指定が不正です。");
  }
  const normalized = normalizeStripeAssignmentInput(input);
  if (!normalized.ok) return invalid(normalized.message);
  const { team, matterId } = normalized.value;
  const supabase = createServerSupabase();

  // Update changes only the target; product / price identify the row and stay as registered.
  if (input.id !== undefined) {
    const { data: stored, error: readError } = await supabase
      .from("stripe_item_mappings")
      .select("team")
      .eq("id", input.id)
      .maybeSingle();
    if (readError) {
      console.error("Stripe の振り分け表の取得に失敗しました:", readError);
      return failure("振り分け表の保存に失敗しました。");
    }
    if (!stored) return invalid(STALE_ROW_MESSAGE);
    const targetError = await validateTarget(supabase, team, matterId, stored.team);
    if (targetError) return targetError;
    const { data: updated, error: updateError } = await supabase
      .from("stripe_item_mappings")
      .update({ team, matter_id: matterId })
      .eq("id", input.id)
      .select("id");
    if (updateError) return mappingWriteFailure(updateError);
    if (!updated || updated.length === 0) return invalid(STALE_ROW_MESSAGE);
    return {};
  }

  const productId =
    typeof input.productId === "string" ? input.productId.trim() : "";
  const priceId =
    typeof input.priceId === "string" ? input.priceId.trim() || null : null;
  const itemName =
    typeof input.itemName === "string" ? input.itemName.trim() : "";
  if (productId === "") return invalid("商品 ID がありません。");
  const targetError = await validateTarget(supabase, team, matterId, null);
  if (targetError) return targetError;

  const { error: insertError } = await supabase
    .from("stripe_item_mappings")
    .insert({
      product_id: productId,
      price_id: priceId,
      item_name: itemName || productId,
      team,
      matter_id: matterId,
    });
  if (insertError) return mappingWriteFailure(insertError);
  return {};
};

const mappingWriteFailure = (writeError: {
  code?: string;
}): StripeAssignmentWriteResult => {
  console.error("Stripe の振り分け表の保存に失敗しました:", writeError);
  if (writeError.code === UNIQUE_VIOLATION) {
    return invalid(
      "この商品（価格）はすでに振り分け表に登録されています。画面を再読み込みしてください。",
    );
  }
  if (writeError.code === FOREIGN_KEY_VIOLATION) {
    return invalid("選択した案件が見つかりません。画面を再読み込みしてください。");
  }
  return failure("振り分け表の保存に失敗しました。");
};

export const deleteStripeItemMapping = async (
  id: number,
): Promise<StripeAssignmentWriteResult> => {
  const { profileInfo, error } = await authorize();
  if (!profileInfo) return { error };
  if (!isPositiveId(id)) return invalid("振り分け表の指定が不正です。");
  const { error: deleteError } = await createServerSupabase()
    .from("stripe_item_mappings")
    .delete()
    .eq("id", id);
  if (deleteError) {
    console.error("Stripe の振り分け表の削除に失敗しました:", deleteError);
    return failure("振り分け表の削除に失敗しました。");
  }
  return {};
};

export type SaveStripePaymentAssignmentInput = {
  paymentId: number;
  team: string;
  matterId: number | null;
};

export const saveStripePaymentAssignment = async (
  input: SaveStripePaymentAssignmentInput,
): Promise<StripeAssignmentWriteResult> => {
  const { profileInfo, error } = await authorize();
  if (!profileInfo) return { error };

  if (!isPositiveId(input.paymentId)) return invalid("決済の指定が不正です。");
  const normalized = normalizeStripeAssignmentInput(input);
  if (!normalized.ok) return invalid(normalized.message);
  const { team, matterId } = normalized.value;
  const supabase = createServerSupabase();
  const { data: stored, error: readError } = await supabase
    .from("stripe_payment_assignments")
    .select("team")
    .eq("payment_id", input.paymentId)
    .maybeSingle();
  if (readError) {
    console.error("Stripe 決済の割り当ての取得に失敗しました:", readError);
    return failure("決済の割り当ての保存に失敗しました。");
  }
  const targetError = await validateTarget(
    supabase,
    team,
    matterId,
    stored?.team ?? null,
  );
  if (targetError) return targetError;

  const { error: writeError } = await supabase
    .from("stripe_payment_assignments")
    .upsert(
      {
        payment_id: input.paymentId,
        team,
        matter_id: matterId,
      },
      { onConflict: "payment_id" },
    );
  if (writeError) {
    console.error("Stripe 決済の割り当ての保存に失敗しました:", writeError);
    if (writeError.code === FOREIGN_KEY_VIOLATION) {
      return invalid(
        "決済または選択した案件が見つかりません。画面を再読み込みしてください。",
      );
    }
    return failure("決済の割り当ての保存に失敗しました。");
  }
  return {};
};

export const deleteStripePaymentAssignment = async (
  paymentId: number,
): Promise<StripeAssignmentWriteResult> => {
  const { profileInfo, error } = await authorize();
  if (!profileInfo) return { error };
  if (!isPositiveId(paymentId)) return invalid("決済の指定が不正です。");
  const { error: deleteError } = await createServerSupabase()
    .from("stripe_payment_assignments")
    .delete()
    .eq("payment_id", paymentId);
  if (deleteError) {
    console.error("Stripe 決済の割り当ての解除に失敗しました:", deleteError);
    return failure("決済の割り当ての解除に失敗しました。");
  }
  return {};
};
