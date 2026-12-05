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

// Team must be an active option, so a typo cannot create a team that no report groups by.
const validateTeam = async (
  team: string,
): Promise<StripeAssignmentWriteResult | null> => {
  const { options, error } = await getSelectOptions("team");
  if (error) {
    console.error("チームの選択肢の取得に失敗しました:", error);
    return failure("チームの選択肢の取得に失敗しました。");
  }
  return options.some((option) => option.value === team)
    ? null
    : invalid("チームを選択してください。");
};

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
  const productId =
    typeof input.productId === "string" ? input.productId.trim() : "";
  const priceId =
    typeof input.priceId === "string" ? input.priceId.trim() || null : null;
  const itemName =
    typeof input.itemName === "string" ? input.itemName.trim() : "";
  if (productId === "") return invalid("商品 ID がありません。");
  const teamError = await validateTeam(team);
  if (teamError) return teamError;

  const supabase = createServerSupabase();
  const row = {
    product_id: productId,
    price_id: priceId,
    item_name: itemName || productId,
    team,
    matter_id: matterId,
  };
  const { error: writeError } =
    input.id !== undefined
      ? await supabase.from("stripe_item_mappings").update(row).eq("id", input.id)
      : await supabase.from("stripe_item_mappings").insert(row);
  if (writeError) {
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
  }
  return {};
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
  const teamError = await validateTeam(normalized.value.team);
  if (teamError) return teamError;

  const { error: writeError } = await createServerSupabase()
    .from("stripe_payment_assignments")
    .upsert(
      {
        payment_id: input.paymentId,
        team: normalized.value.team,
        matter_id: normalized.value.matterId,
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
