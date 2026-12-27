"use client";

import { Button, Group } from "@mantine/core";
import Link from "next/link";

type Props = {
  canEditRecurringCosts: boolean;
  canEditExtraEntries: boolean;
  canImportStatements: boolean;
  // Target month shown on the statement; carried to the extra-entries link as `?month=`.
  month?: string; // "YYYY-MM"
};

// Links from the statement to accounting masters. Each button is gated by its own route's ROUTE_PERMISSIONS so the UI stays consistent with middleware if the roles diverge later.
const AccountingMasterActions = ({
  canEditRecurringCosts,
  canEditExtraEntries,
  canImportStatements,
  month,
}: Props) => {
  if (!canEditRecurringCosts && !canEditExtraEntries && !canImportStatements) {
    return null;
  }

  return (
    <Group justify="flex-end" gap="xs" className="mb-2">
      {canEditRecurringCosts && (
        <Button
          component={Link}
          href="/recurring-costs"
          size="xs"
          variant="light"
        >
          定期費用マスタを管理
        </Button>
      )}
      {canImportStatements && (
        <Button
          component={Link}
          href="/statement-imports"
          size="xs"
          variant="light"
        >
          明細を取り込む
        </Button>
      )}
      {canEditExtraEntries && (
        <Button
          component={Link}
          href={month ? `/extra-entries?month=${month}` : "/extra-entries"}
          size="xs"
          variant="light"
        >
          経理追加収支を管理
        </Button>
      )}
    </Group>
  );
};

export default AccountingMasterActions;
