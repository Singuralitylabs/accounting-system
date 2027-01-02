import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { notifyError, notifySuccess } from "../utils/notify";
import type { StatementWriteResult } from "../utils/supabase/statementImports";

// Runs a statement write, reports the result and refreshes the screen. The refresh also happens on
// failure: a rejected write usually means the list on screen is out of date.
export const useStatementWrite = () => {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [isWriting, setIsWriting] = useState(false);
  // Stays pending until the new list is shown; otherwise the lines just handled could be sent again.
  const [isRefreshing, startRefresh] = useTransition();

  const run = async (
    write: () => Promise<StatementWriteResult>,
    // A function when the text depends on the result.
    successMessage: string | (() => string),
  ): Promise<boolean> => {
    setIsWriting(true);
    try {
      const { error } = await write();
      if (error) {
        notifyError(error.message);
        return false;
      }
      notifySuccess(
        typeof successMessage === "function"
          ? successMessage()
          : successMessage,
      );
      return true;
    } catch {
      notifyError("処理の結果を確認できませんでした。最新の内容を表示します。");
      return false;
    } finally {
      // Registered lines are extra entries and change the P&L (both cached by TanStack Query).
      queryClient.invalidateQueries({ queryKey: ["extraEntries"] });
      queryClient.invalidateQueries({ queryKey: ["profitLoss"] });
      startRefresh(() => router.refresh());
      setIsWriting(false);
    }
  };

  return { run, isPending: isWriting || isRefreshing };
};
