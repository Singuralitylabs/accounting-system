"use client";

import { Button, Paper, Table, Text } from "@mantine/core";
import { useStatementWrite } from "@/app/hooks/useStatementWrite";
import { confirmAction } from "@/app/utils/confirmAction";
import { formatDateTimeToJp } from "@/app/utils/formatter";
import type { StatementImportRow } from "@/app/utils/supabase/statementImportData";
import { cancelStatementImport } from "@/app/utils/supabase/statementImports";

type Props = {
  imports: StatementImportRow[];
};

const StatementHistory = ({ imports }: Props) => {
  const { run, isPending } = useStatementWrite();

  const handleCancel = async (row: StatementImportRow) => {
    const confirmed = await confirmAction(
      `「${row.file_name}」の取り込みを取り消しますか？\nこの回に追加した ${row.inserted_count} 件の明細が消えます。承認済みの明細があるときは取り消せません。\n期間が重なる別の CSV を後から取り込んでいる場合は、重なった明細も消えるため、その CSV をもう一度取り込んでください。`,
      { confirmLabel: "取り消す", confirmColor: "red" },
    );
    if (!confirmed) return;
    await run(
      () => cancelStatementImport(row.id),
      "取り込みを取り消しました。",
    );
  };

  if (imports.length === 0) {
    return (
      <Text c="dimmed" className="py-8 text-center">
        取り込み履歴はありません。
      </Text>
    );
  }

  return (
    <div className="px-4 pb-8">
      <Paper withBorder radius="md" className="overflow-x-auto">
        <Table verticalSpacing="sm" className="whitespace-nowrap">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>取り込み日時</Table.Th>
              <Table.Th>取り込み元</Table.Th>
              <Table.Th>ファイル名</Table.Th>
              <Table.Th>取り込んだ人</Table.Th>
              <Table.Th className="text-right">追加</Table.Th>
              <Table.Th className="text-right">取り込み済みで除外</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {imports.map((row) => (
              <Table.Tr key={row.id}>
                <Table.Td>{formatDateTimeToJp(row.inserted_at)}</Table.Td>
                <Table.Td>{row.statement_sources.name}</Table.Td>
                <Table.Td>{row.file_name}</Table.Td>
                <Table.Td>{row.imported_by_name}</Table.Td>
                <Table.Td className="text-right">
                  {row.inserted_count} 件
                </Table.Td>
                <Table.Td className="text-right">
                  {row.skipped_count} 件
                </Table.Td>
                <Table.Td>
                  <Button
                    size="xs"
                    variant="outline"
                    color="red"
                    disabled={isPending}
                    onClick={() => handleCancel(row)}
                  >
                    取り消す
                  </Button>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Paper>
    </div>
  );
};

export default StatementHistory;
