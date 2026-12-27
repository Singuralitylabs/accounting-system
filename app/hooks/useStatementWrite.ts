import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { notifyError, notifySuccess } from "../utils/notify";
import type { StatementWriteResult } from "../utils/supabase/statementImports";

// Runs a statement write, reports the result and refreshes the screen. The refresh also happens on
// failure: a rejected write usually means the list on screen is out of date.
export const useStatementWrite = () => {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [isPending, setIsPending] = useState(false);

  const run = async (
    write: () => Promise<StatementWriteResult>,
    // A function when the text depends on the result.
    successMessage: string | (() => string),
  ): Promise<boolean> => {
    setIsPending(true);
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
      router.refresh();
      setIsPending(false);
    }
  };

  return { run, isPending };
};
