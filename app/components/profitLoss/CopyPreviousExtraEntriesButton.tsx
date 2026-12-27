"use client";

import { Button, Tooltip } from "@mantine/core";
import {
  useCopyExtraEntriesFromPreviousMonth,
  usePreviousMonthExtraEntries,
} from "@/app/hooks/useExtraEntryData";
import { confirmAction } from "@/app/utils/confirmAction";
import { addMonths, formatMonthLabel } from "@/app/utils/formatter";
import { notifyError, notifySuccess, toErrorMessage } from "@/app/utils/notify";
import { CLOSED_MONTH_LOCK_MESSAGE } from "@/app/utils/profitLossClosing";

type Props = {
  month: string; // "YYYY-MM"
  hasExistingEntries: boolean;
  isClosed: boolean;
};

// Shown to accounting/admin only (caller checks canEditExtraEntries; writes are also RLS-restricted).
const CopyPreviousExtraEntriesButton = ({
  month,
  hasExistingEntries,
  isClosed,
}: Props) => {
  const previousMonth = addMonths(month, -1);
  const {
    data: previousEntries,
    isLoading,
    isError,
  } = usePreviousMonthExtraEntries(month);
  const copyMutation = useCopyExtraEntriesFromPreviousMonth();

  const previousCount = previousEntries?.length ?? 0;
  const disabledReason = isClosed
    ? CLOSED_MONTH_LOCK_MESSAGE
    : isLoading
      ? "前月の経理追加収支を確認しています…"
      : isError
        ? "前月の経理追加収支の確認に失敗しました。"
        : previousCount === 0
          ? "前月にコピーできる経理追加収支がありません（明細から登録した分は対象外です）。"
          : null;

  const handleCopy = async () => {
    if (!previousEntries?.length) return;

    const appendNote = hasExistingEntries
      ? "\n※ 当月には既に経理追加収支が登録されています。コピーした明細は追記されます。"
      : "";
    const confirmed = await confirmAction(
      `${formatMonthLabel(previousMonth)}の経理追加収支 ${previousCount} 件を${formatMonthLabel(
        month,
      )}へコピーしますか？\n（カード・銀行の明細から登録した分は含みません）${appendNote}`,
    );
    if (!confirmed) return;

    try {
      const { insertedCount, skippedCount } = await copyMutation.mutateAsync({
        sourceIds: previousEntries.map((entry) => entry.id),
        targetMonth: month,
      });
      if (insertedCount === 0 && skippedCount > 0) {
        notifySuccess(
          "当月に同一内容の経理追加収支が既に登録されているため、コピーをスキップしました。",
        );
      } else if (skippedCount > 0) {
        notifySuccess(
          `${insertedCount}件の経理追加収支をコピーしました（${skippedCount}件は当月に同一内容が既にあるためスキップしました）。`,
        );
      } else {
        notifySuccess(`${insertedCount}件の経理追加収支をコピーしました。`);
      }
    } catch (error) {
      console.error("経理追加収支の前月コピーに失敗しました:", error);
      notifyError(
        toErrorMessage(error, "経理追加収支の前月コピーに失敗しました。"),
      );
    }
  };

  return (
    <Tooltip label={disabledReason} disabled={!disabledReason}>
      <span>
        <Button
          type="button"
          size="xs"
          variant="light"
          disabled={!!disabledReason}
          loading={copyMutation.isPending}
          onClick={handleCopy}
        >
          前月の経理追加収支をコピー
        </Button>
      </span>
    </Tooltip>
  );
};

export default CopyPreviousExtraEntriesButton;
