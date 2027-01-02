"use server";

// Writes for card / bank statement import. RLS also limits them to accounting / admin; the role
// check here gives a clear message first.

import { AccessFailure } from "../../types/types";
import { STATEMENT_WRITE_CLASSES } from "../permissions";
import { CLOSED_MONTH_LOCK_MESSAGE } from "../profitLossClosing";
import {
  MAX_STATEMENT_LINES,
  isStatementLine,
  parseStatementMapping,
  type StatementKind,
  type StatementLine,
  type StatementMapping,
} from "../statementCsv";
import { isTaxRate, type StatementRegistration } from "../statementInbox";
import type { StatementLink } from "../statementRecurring";
import { createServerSupabase } from "./clients";
import {
  FOREIGN_KEY_VIOLATION,
  UNIQUE_VIOLATION,
  isMonthClosedError,
} from "./errorCodes";
import { fetchAllByIds } from "./paging";
import { getAuthorizedViewer } from "./viewerAccess";

export type StatementWriteResult = { error?: AccessFailure };

const SUBJECT = "明細の取り込み";

const authorize = () =>
  getAuthorizedViewer(
    STATEMENT_WRITE_CLASSES,
    SUBJECT,
    `${SUBJECT}の権限がありません。`,
  );

const failure = (message: string): { error: AccessFailure } => ({
  error: { kind: "fetchFailed", message },
});

const invalid = (message: string): { error: AccessFailure } => ({
  error: { kind: "validationFailed", message },
});

const isPositiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isFilledText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const isTextOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

export type StatementSourceInput = {
  id: number | null; // null = register a new source
  name: string;
  kind: StatementKind;
  paymentMethod: string;
  mapping: StatementMapping;
};

export type ImportStatementResult =
  | { insertedCount: number; skippedLines: StatementLine[]; error?: undefined }
  | { error: AccessFailure };

// Saves the source (with its mapping, so the next import skips the setup) and adds the lines that
// were not imported before. Safe to repeat: known lines are skipped by the DB.
export const importStatement = async (
  source: StatementSourceInput,
  fileName: string,
  lines: StatementLine[],
): Promise<ImportStatementResult> => {
  const { profileInfo, error } = await authorize();
  if (!profileInfo) return { error };

  const mapping = parseStatementMapping(source?.mapping);
  if (
    !isFilledText(source?.name) ||
    !isFilledText(source.paymentMethod) ||
    (source.kind !== "card" && source.kind !== "bank") ||
    !(source.id === null || isPositiveId(source.id)) ||
    !mapping
  ) {
    return invalid("取り込み元の設定に未入力の項目があります。");
  }
  if (!Array.isArray(lines) || lines.length === 0) {
    return invalid("取り込める明細がありません。");
  }
  if (lines.length > MAX_STATEMENT_LINES) {
    return invalid(
      `一度に取り込めるのは ${MAX_STATEMENT_LINES} 件までです。期間を分けて取り込んでください。`,
    );
  }
  if (!lines.every(isStatementLine)) {
    return invalid("明細の形式が不正です。ファイルを選び直してください。");
  }

  const supabase = createServerSupabase();
  const row = {
    name: source.name.trim(),
    payment_method: source.paymentMethod,
    mapping,
  };
  // The kind is fixed once lines exist: it decides how amounts are read.
  const { data: saved, error: sourceError } = source.id
    ? await supabase
        .from("statement_sources")
        .update(row)
        .eq("id", source.id)
        .eq("kind", source.kind)
        .select("id")
    : await supabase
        .from("statement_sources")
        .insert({ ...row, kind: source.kind })
        .select("id");
  if (sourceError?.code === UNIQUE_VIOLATION) {
    return invalid(
      "同じ名前の取り込み元があります。取り込み元の一覧から選んでください。",
    );
  }
  if (sourceError) {
    console.error("明細の取り込み元の保存に失敗しました:", sourceError);
    return failure("取り込み元の保存に失敗しました。");
  }
  if (!saved || saved.length === 0) {
    return invalid(
      "取り込み元が見つかりません。画面を再読み込みしてください。",
    );
  }

  const { data, error: importError } = await supabase.rpc(
    "import_statement_items",
    {
      p_source_id: saved[0].id,
      p_file_name:
        typeof fileName === "string" ? fileName.slice(0, 200) : "",
      p_items: lines.map((line) => ({
        entry_type: line.entryType,
        item_date: line.itemDate,
        payee: line.payee,
        amount: line.amount,
      })),
    },
  );
  const counts = data?.[0];
  if (importError || !counts) {
    console.error("明細の取り込みに失敗しました:", importError);
    return failure(
      "明細の取り込みに失敗しました。もう一度取り込んでください（取り込み済みの明細は重複しません）。",
    );
  }
  return {
    insertedCount: counts.inserted_count,
    // Positions are 1-based.
    skippedLines: counts.skipped_lines.map((position) => lines[position - 1]),
  };
};

const isRegistration = (value: unknown): value is StatementRegistration => {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Partial<StatementRegistration>;
  const amount =
    row.entry_type === "income" ? row.billing_amount : row.expense_amount;
  const otherAmount =
    row.entry_type === "income" ? row.expense_amount : row.billing_amount;
  return (
    isPositiveId(row.item_id) &&
    isTaxRate(row.tax_rate) &&
    (row.entry_type === "income" || row.entry_type === "expense") &&
    isFilledText(row.category) &&
    isFilledText(row.description) &&
    // A missing date would book the entry as "month undecided"; extra_entries allows it, imports do not.
    typeof row.entry_date === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(row.entry_date) &&
    isPositiveId(row.manager_id) &&
    isTextOrNull(row.team) &&
    isTextOrNull(row.billing_target) &&
    isTextOrNull(row.payment_method) &&
    typeof amount === "number" &&
    Number.isFinite(amount) &&
    amount !== 0 &&
    otherAmount === null
  );
};

const isLink = (value: unknown): value is StatementLink => {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Partial<StatementLink>;
  return (
    isPositiveId(row.item_id) &&
    isTaxRate(row.tax_rate) &&
    isPositiveId(row.recurring_cost_id) &&
    typeof row.recurring_month === "string" &&
    /^\d{4}-(0[1-9]|1[0-2])-01$/.test(row.recurring_month) &&
    (row.actual_amount === null ||
      (typeof row.actual_amount === "number" &&
        Number.isSafeInteger(row.actual_amount) &&
        row.actual_amount > 0)) &&
    isFilledText(row.reason)
  );
};

const STALE_MESSAGE =
  "他の利用者が処理した明細が含まれていたため、何も変更しませんでした。最新の内容を表示します。";

// entries go to extra_entries (P&L); links settle a recurring cost that is in the P&L already.
export const approveStatementItems = async ({
  entries,
  links,
}: {
  entries: StatementRegistration[];
  links: StatementLink[];
}): Promise<StatementWriteResult> => {
  const { profileInfo, error } = await authorize();
  if (!profileInfo) return { error };
  if (
    !Array.isArray(entries) ||
    !Array.isArray(links) ||
    entries.length + links.length === 0 ||
    !entries.every(isRegistration) ||
    !links.every(isLink)
  ) {
    return invalid("承認する内容に未入力の項目があります。");
  }

  const { error: rpcError } = await createServerSupabase().rpc(
    "approve_statement_items",
    { p_entries: entries, p_links: links },
  );
  if (!rpcError) return {};
  if (rpcError.message.includes("NOT_APPLIED")) return invalid(STALE_MESSAGE);
  if (isMonthClosedError(rpcError)) {
    return invalid(`${CLOSED_MONTH_LOCK_MESSAGE}（何も変更していません）`);
  }
  // Another user linked that month, or deleted the recurring cost, in the meantime. extra_entries has
  // foreign keys of its own (the manager), so the constraint name decides.
  if (
    (rpcError.code === UNIQUE_VIOLATION ||
      rpcError.code === FOREIGN_KEY_VIOLATION) &&
    rpcError.message.includes("statement_items_recurring")
  ) {
    return invalid(
      rpcError.code === UNIQUE_VIOLATION
        ? "同じ定期費用の同じ月に結び付け済みの明細があるため、何も変更しませんでした。最新の内容を表示します。"
        : "選択した定期費用が削除されているため、何も変更しませんでした。最新の内容を表示します。",
    );
  }
  console.error("明細の承認に失敗しました:", rpcError);
  // An empty code is a transport failure: the commit may have gone through. Retrying is safe because
  // a registered line is rejected with NOT_APPLIED.
  return failure(
    rpcError.code
      ? "明細の承認に失敗しました。何も変更していません。"
      : "明細の承認の結果を確認できませんでした。最新の内容を表示します。",
  );
};

export const setStatementItemsExcluded = async (
  itemIds: number[],
  excluded: boolean,
): Promise<StatementWriteResult> => {
  const { profileInfo, error } = await authorize();
  if (!profileInfo) return { error };
  if (
    !Array.isArray(itemIds) ||
    itemIds.length === 0 ||
    !itemIds.every(isPositiveId)
  ) {
    return invalid("明細の指定が不正です。");
  }

  const update = createServerSupabase()
    .from("statement_items")
    .update({ excluded_at: excluded ? new Date().toISOString() : null })
    .in("id", itemIds)
    .is("extra_entry_id", null)
    .is("recurring_cost_id", null);
  const { data, error: updateError } = await (
    excluded
      ? update.is("excluded_at", null)
      : update.not("excluded_at", "is", null)
  ).select("id");
  if (updateError) {
    console.error("明細の対象外の変更に失敗しました:", updateError);
    return failure("明細の変更に失敗しました。");
  }
  if ((data ?? []).length < itemIds.length) {
    return invalid(
      "他の利用者が処理した明細は変更しませんでした。最新の内容を表示します。",
    );
  }
  return {};
};

// Puts a linked line back in the inbox. An actual amount set together with the link stays: it may have
// been edited since.
export const unlinkStatementItem = async (
  itemId: number,
): Promise<StatementWriteResult> => {
  const { profileInfo, error } = await authorize();
  if (!profileInfo) return { error };
  if (!isPositiveId(itemId)) return invalid("明細の指定が不正です。");

  const { data, error: updateError } = await createServerSupabase()
    .from("statement_items")
    .update({ recurring_cost_id: null })
    .eq("id", itemId)
    .not("recurring_cost_id", "is", null)
    .select("id");
  if (updateError) {
    console.error("明細の結び付けの取り消しに失敗しました:", updateError);
    return failure("結び付けの取り消しに失敗しました。");
  }
  if (!data || data.length === 0) {
    return invalid("この明細の結び付けは取り消し済みです。");
  }
  return {};
};

export const cancelStatementImport = async (
  importId: number,
): Promise<StatementWriteResult> => {
  const { profileInfo, error } = await authorize();
  if (!profileInfo) return { error };
  if (!isPositiveId(importId)) return invalid("取り込みの指定が不正です。");

  const { data, error: deleteError } = await createServerSupabase()
    .from("statement_imports")
    .delete()
    .eq("id", importId)
    .select("id");
  if (deleteError?.message.includes("STATEMENT_ITEM_REGISTERED")) {
    return invalid(
      "承認済みの明細があるため取り消せません。先に、経理追加収支から該当の行を削除するか、「処理済み」で定期費用との結び付けを取り消してください。",
    );
  }
  if (deleteError) {
    console.error("明細の取り込みの取り消しに失敗しました:", deleteError);
    return failure("取り込みの取り消しに失敗しました。");
  }
  if (!data || data.length === 0) {
    return invalid("この取り込みは取り消し済みです。");
  }
  return {};
};

export type StatementOrigin = {
  id: number;
  extra_entry_id: number;
  item_date: string;
  payee: string;
  amount: number;
  statement_sources: { name: string };
};

// Statement lines behind the given extra entries (shown on the extra entries screen).
export const getStatementOrigins = async (
  entryIds: number[],
): Promise<
  | { origins: StatementOrigin[]; error?: undefined }
  | { origins?: undefined; error: AccessFailure }
> => {
  const supabase = createServerSupabase();
  const { data, error } = await fetchAllByIds<StatementOrigin>(
    entryIds,
    (chunk, afterId, limit) =>
      supabase
        .from("statement_items")
        .select(
          "id, extra_entry_id, item_date, payee, amount, statement_sources(name)",
        )
        .in("extra_entry_id", chunk)
        .gt("id", afterId)
        .order("id", { ascending: true })
        .limit(limit)
        .returns<StatementOrigin[]>(),
  );
  if (error) {
    console.error("取り込み元の明細の取得に失敗しました:", error);
    return failure("取り込み元の明細の取得に失敗しました。");
  }
  return { origins: data ?? [] };
};
