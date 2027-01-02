"use client";

import { Badge, Button, Pagination, Paper, Table, Text } from "@mantine/core";
import Link from "next/link";
import { useListPagination } from "@/app/hooks/useListPagination";
import { useStatementWrite } from "@/app/hooks/useStatementWrite";
import { teamLabel } from "@/app/utils/constants";
import { formatCurrency, formatDateToJp } from "@/app/utils/formatter";
import type { DoneRow } from "@/app/utils/supabase/statementImportData";
import { setStatementItemsExcluded } from "@/app/utils/supabase/statementImports";

type Props = {
  rows: DoneRow[];
};

const PAGE_SIZE = 50;

const StatementDoneList = ({ rows }: Props) => {
  const { run, isPending } = useStatementWrite();
  const { pagedItems, page, setPage, totalPages, showPagination } =
    useListPagination(rows, { initialPerPage: PAGE_SIZE });

  if (rows.length === 0) {
    return (
      <Text c="dimmed" className="py-8 text-center">
        処理済みの明細はありません。
      </Text>
    );
  }

  return (
    <div className="px-4 pb-8">
      <Text size="sm" c="dimmed" mb="md">
        承認した明細（新しい順に 300
        件まで）と対象外にした明細です。承認済みの内容の修正・削除は経理追加収支で行います。経理追加収支を削除すると、明細は取り込み箱に戻ります。
      </Text>
      <Paper withBorder radius="md" className="overflow-x-auto">
        <Table verticalSpacing="sm" className="whitespace-nowrap">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>状態</Table.Th>
              <Table.Th>取り込み元</Table.Th>
              <Table.Th>明細の日付</Table.Th>
              <Table.Th>明細の内容</Table.Th>
              <Table.Th className="text-right">明細の金額（税込）</Table.Th>
              <Table.Th>登録内容</Table.Th>
              <Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {pagedItems.map(({ item, entry }) => (
              <Table.Tr key={item.id}>
                <Table.Td>
                  <Badge color={entry ? "teal" : "gray"} variant="light">
                    {entry ? "承認済み" : "対象外"}
                  </Badge>
                </Table.Td>
                <Table.Td>{item.sourceName}</Table.Td>
                <Table.Td>{formatDateToJp(item.itemDate)}</Table.Td>
                <Table.Td>{item.payee}</Table.Td>
                <Table.Td className="text-right">
                  {item.entryType === "income" ? "収入 " : "支出 "}
                  {formatCurrency(item.amount)}
                </Table.Td>
                <Table.Td>
                  {entry
                    ? `${entry.description}（${entry.category}・${teamLabel(entry.team)}）`
                    : "-"}
                </Table.Td>
                <Table.Td>
                  {entry ? (
                    <Button
                      component={Link}
                      href={
                        entry.entry_date
                          ? `/extra-entries?month=${entry.entry_date.slice(0, 7)}`
                          : "/extra-entries"
                      }
                      size="xs"
                      variant="light"
                    >
                      経理追加収支を開く
                    </Button>
                  ) : (
                    <Button
                      size="xs"
                      variant="default"
                      disabled={isPending}
                      onClick={() =>
                        run(
                          () => setStatementItemsExcluded([item.id], false),
                          "取り込み箱に戻しました。",
                        )
                      }
                    >
                      取り込み箱に戻す
                    </Button>
                  )}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Paper>
      {showPagination && (
        <Pagination
          className="mt-4"
          total={totalPages}
          value={page}
          onChange={setPage}
        />
      )}
    </div>
  );
};

export default StatementDoneList;
