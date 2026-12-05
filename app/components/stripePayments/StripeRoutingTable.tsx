"use client";

import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button, Group, Paper, Table, Text, Title } from "@mantine/core";
import { formatCurrency, formatDateTimeToJp } from "@/app/utils/formatter";
import { confirmAction } from "@/app/utils/confirmAction";
import { notifyError, notifySuccess } from "@/app/utils/notify";
import type {
  StripeMappingListRow,
  StripeRoutingData,
} from "@/app/utils/supabase/stripeAssignmentData";
import {
  deleteStripeItemMapping,
  deleteStripePaymentAssignment,
  saveStripeItemMapping,
  type StripeAssignmentWriteResult,
} from "@/app/utils/supabase/stripeAssignments";
import { stripeRowTeam } from "@/app/utils/stripeAssignment";
import StripeAssignmentModal from "./StripeAssignmentModal";

type Props = {
  routing: StripeRoutingData;
};

const matterText = (
  matterId: number | null,
  title: string | null | undefined,
) => (matterId === null ? "-" : `#${matterId} ${title ?? ""}`);

// The mapping table and per-payment assignments, with edit / delete.
const StripeRoutingTable = ({ routing }: Props) => {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<StripeMappingListRow | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const runDelete = async (
    key: string,
    message: string,
    action: () => Promise<StripeAssignmentWriteResult>,
    successMessage: string,
  ) => {
    if (!(await confirmAction(message))) return;
    setBusyKey(key);
    try {
      const { error } = await action();
      if (error) {
        notifyError(error.message);
        return;
      }
      notifySuccess(successMessage);
      // The P&L is cached by TanStack Query across client navigation; routing changes its totals.
      queryClient.invalidateQueries({ queryKey: ["profitLoss"] });
      router.refresh();
    } catch {
      notifyError("削除に失敗しました。");
    } finally {
      setBusyKey(null);
    }
  };

  const mappings = [...routing.mappings].sort(
    (a, b) =>
      a.item_name.localeCompare(b.item_name, "ja") ||
      a.product_id.localeCompare(b.product_id) ||
      (a.price_id ?? "").localeCompare(b.price_id ?? ""),
  );
  const assignments = [...routing.assignments].sort((a, b) =>
    (b.stripe_payments?.paid_at ?? "").localeCompare(
      a.stripe_payments?.paid_at ?? "",
    ),
  );

  return (
    <div>
      <Text size="sm" c="dimmed" mb="md">
        振り分け表は Stripe の商品 ID（価格
        ID）ごとのチーム・案件です。価格単位の登録は同じ商品の商品単位の登録より優先し、決済単位の割り当てはどちらよりも優先します。変更は確定済みの月には自動で反映されず、損益計算書の「確定後の変更」に表示されます。
      </Text>

      <Title order={4} mb="xs">
        振り分け表（{mappings.length}）
      </Title>
      {mappings.length === 0 ? (
        <Text c="dimmed" className="py-4">
          まだ登録がありません。「未振り分け」から登録してください。
        </Text>
      ) : (
        <Paper withBorder radius="md" className="mb-6 overflow-x-auto">
          <Table verticalSpacing="sm" highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>項目名</Table.Th>
                <Table.Th>商品 ID</Table.Th>
                <Table.Th>価格 ID</Table.Th>
                <Table.Th>チーム</Table.Th>
                <Table.Th>案件</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {mappings.map((mapping) => (
                <Table.Tr key={mapping.id}>
                  <Table.Td>{mapping.item_name}</Table.Td>
                  <Table.Td className="font-mono text-xs">
                    {mapping.product_id}
                  </Table.Td>
                  <Table.Td className="font-mono text-xs">
                    {mapping.price_id ?? "すべての価格"}
                  </Table.Td>
                  <Table.Td>{stripeRowTeam(mapping)}</Table.Td>
                  <Table.Td>
                    {matterText(mapping.matter_id, mapping.matters?.title)}
                  </Table.Td>
                  <Table.Td>
                    <Group gap="xs" wrap="nowrap">
                      <Button
                        size="xs"
                        variant="light"
                        onClick={() => setEditing(mapping)}
                      >
                        編集
                      </Button>
                      <Button
                        size="xs"
                        variant="light"
                        color="red"
                        loading={busyKey === `mapping-${mapping.id}`}
                        onClick={() =>
                          runDelete(
                            `mapping-${mapping.id}`,
                            `「${mapping.item_name}」を振り分け表から削除しますか？この商品の決済は未振り分けに戻ります。`,
                            () => deleteStripeItemMapping(mapping.id),
                            "振り分け表から削除しました。",
                          )
                        }
                      >
                        削除
                      </Button>
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Paper>
      )}

      <Title order={4} mb="xs">
        決済単位の割り当て（{assignments.length}）
      </Title>
      {assignments.length === 0 ? (
        <Text c="dimmed" className="py-4">
          決済単位の割り当てはありません。
        </Text>
      ) : (
        <Paper withBorder radius="md" className="overflow-x-auto">
          <Table verticalSpacing="sm" highlightOnHover>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>決済日時</Table.Th>
                <Table.Th>顧客名</Table.Th>
                <Table.Th className="text-right">決済額</Table.Th>
                <Table.Th>チーム</Table.Th>
                <Table.Th>案件</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {assignments.map((assignment) => (
                <Table.Tr key={assignment.payment_id}>
                  <Table.Td>
                    {assignment.stripe_payments
                      ? formatDateTimeToJp(assignment.stripe_payments.paid_at)
                      : "-"}
                  </Table.Td>
                  <Table.Td>
                    {assignment.stripe_payments?.customer_name ?? "-"}
                  </Table.Td>
                  <Table.Td className="text-right">
                    {assignment.stripe_payments
                      ? formatCurrency(assignment.stripe_payments.amount)
                      : "-"}
                  </Table.Td>
                  <Table.Td>{stripeRowTeam(assignment)}</Table.Td>
                  <Table.Td>
                    {matterText(
                      assignment.matter_id,
                      assignment.matters?.title,
                    )}
                  </Table.Td>
                  <Table.Td>
                    <Button
                      size="xs"
                      variant="light"
                      color="red"
                      loading={
                        busyKey === `assignment-${assignment.payment_id}`
                      }
                      onClick={() =>
                        runDelete(
                          `assignment-${assignment.payment_id}`,
                          "この決済の割り当てを解除しますか？振り分け表で振り分けられない場合は未振り分けに戻ります。",
                          () =>
                            deleteStripePaymentAssignment(
                              assignment.payment_id,
                            ),
                          "割り当てを解除しました。",
                        )
                      }
                    >
                      解除
                    </Button>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Paper>
      )}

      {editing && (
        <StripeAssignmentModal
          key={`edit-${editing.id}`}
          opened
          onClose={() => setEditing(null)}
          title="振り分け表を編集"
          description={`「${editing.item_name}」（${editing.product_id}${editing.price_id ? ` / ${editing.price_id}` : ""}）の振り分け先を変更します。`}
          initial={{
            team: stripeRowTeam(editing),
            matterId: editing.matter_id,
          }}
          matters={routing.matters}
          successMessage="振り分け表を更新しました。"
          onSave={(value) =>
            saveStripeItemMapping({
              id: editing.id,
              productId: editing.product_id,
              priceId: editing.price_id,
              itemName: editing.item_name,
              team: value.team,
              matterId: value.matterId,
            })
          }
        />
      )}
    </div>
  );
};

export default StripeRoutingTable;
