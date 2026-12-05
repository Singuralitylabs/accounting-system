"use client";

import { useMemo, useState } from "react";
import { Badge, Button, Paper, Table, Text, Title } from "@mantine/core";
import { formatCurrency, formatDateTimeToJp } from "@/app/utils/formatter";
import {
  STRIPE_UNASSIGNED_REASON_LABELS,
  buildStripeMappingIndex,
  collectStripeUnassigned,
  stripePaymentName,
  type StripeAssignablePayment,
  type UnassignedPayment,
  type UnassignedProductGroup,
} from "@/app/utils/stripeAssignment";
import type { StripeRoutingData } from "@/app/utils/supabase/stripeAssignmentData";
import {
  saveStripeItemMapping,
  saveStripePaymentAssignment,
} from "@/app/utils/supabase/stripeAssignments";
import StripeAssignmentModal from "./StripeAssignmentModal";

type Props = {
  payments: StripeAssignablePayment[];
  routing: StripeRoutingData;
};

type ModalState =
  | { type: "product"; group: UnassignedProductGroup }
  | { type: "payment"; entry: UnassignedPayment };

// Payments no mapping / assignment routes to a team; they are left out of the profit and loss statement.
const StripeUnassignedList = ({ payments, routing }: Props) => {
  const [modal, setModal] = useState<ModalState | null>(null);
  const unassigned = useMemo(
    () =>
      collectStripeUnassigned(
        payments,
        buildStripeMappingIndex(routing.mappings, routing.assignments),
      ),
    [payments, routing],
  );

  if (
    unassigned.productGroups.length === 0 &&
    unassigned.payments.length === 0
  ) {
    return (
      <Text c="dimmed" className="py-8 text-center">
        未振り分けの決済はありません。
      </Text>
    );
  }

  return (
    <div>
      <Text size="sm" c="dimmed" mb="md">
        ここに出ている決済は、チームに振り分けるまで損益計算書に計上されません。商品を振り分け表に登録すると、その商品の以後の決済にも適用されます。
      </Text>

      {unassigned.productGroups.length > 0 && (
        <>
          <Title order={4} mb="xs">
            振り分け表に未登録の商品（{unassigned.productGroups.length}）
          </Title>
          <Paper withBorder radius="md" className="mb-6 overflow-x-auto">
            <Table verticalSpacing="sm" highlightOnHover>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>項目名</Table.Th>
                  <Table.Th>商品 ID</Table.Th>
                  <Table.Th className="text-right">決済件数</Table.Th>
                  <Table.Th className="text-right">決済額</Table.Th>
                  <Table.Th>最終決済日時</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {unassigned.productGroups.map((group) => (
                  <Table.Tr key={group.productId}>
                    <Table.Td>{group.itemName}</Table.Td>
                    <Table.Td className="font-mono text-xs">
                      {group.productId}
                    </Table.Td>
                    <Table.Td className="text-right">
                      {group.paymentCount}
                    </Table.Td>
                    <Table.Td className="text-right">
                      {formatCurrency(group.amount)}
                    </Table.Td>
                    <Table.Td>{formatDateTimeToJp(group.lastPaidAt)}</Table.Td>
                    <Table.Td>
                      <Button
                        size="xs"
                        onClick={() => setModal({ type: "product", group })}
                      >
                        振り分け表に登録
                      </Button>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Paper>
        </>
      )}

      {unassigned.payments.length > 0 && (
        <>
          <Title order={4} mb="xs">
            個別の割り当てが必要な決済（{unassigned.payments.length}）
          </Title>
          <Paper withBorder radius="md" className="overflow-x-auto">
            <Table verticalSpacing="sm" highlightOnHover>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>決済日時</Table.Th>
                  <Table.Th>顧客名</Table.Th>
                  <Table.Th>項目名</Table.Th>
                  <Table.Th className="text-right">決済額</Table.Th>
                  <Table.Th>理由</Table.Th>
                  <Table.Th />
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {unassigned.payments.map((entry) => (
                  <Table.Tr key={entry.payment.id}>
                    <Table.Td>
                      {formatDateTimeToJp(entry.payment.paid_at)}
                    </Table.Td>
                    <Table.Td>{entry.payment.customer_name ?? "-"}</Table.Td>
                    <Table.Td>
                      {stripePaymentName(entry.payment.items)}
                    </Table.Td>
                    <Table.Td className="text-right">
                      {formatCurrency(entry.payment.amount)}
                    </Table.Td>
                    <Table.Td>
                      <Badge color="yellow" variant="light">
                        {STRIPE_UNASSIGNED_REASON_LABELS[entry.reason]}
                      </Badge>
                    </Table.Td>
                    <Table.Td>
                      <Button
                        size="xs"
                        onClick={() => setModal({ type: "payment", entry })}
                      >
                        この決済を割り当て
                      </Button>
                    </Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </Paper>
        </>
      )}

      {modal?.type === "product" && (
        <StripeAssignmentModal
          key={`product-${modal.group.productId}`}
          opened
          onClose={() => setModal(null)}
          title="振り分け表に登録"
          description={`「${modal.group.itemName}」（${modal.group.productId}）の決済の振り分け先を選んでください。`}
          matters={routing.matters}
          prices={modal.group.prices}
          successMessage="振り分け表に登録しました。"
          onSave={(value) =>
            saveStripeItemMapping({
              productId: modal.group.productId,
              priceId: value.priceId,
              itemName:
                modal.group.prices.find(
                  (price) => price.priceId === value.priceId,
                )?.itemName ?? modal.group.itemName,
              team: value.team,
              matterId: value.matterId,
            })
          }
        />
      )}
      {modal?.type === "payment" && (
        <StripeAssignmentModal
          key={`payment-${modal.entry.payment.id}`}
          opened
          onClose={() => setModal(null)}
          title="決済を割り当て"
          description={`${formatDateTimeToJp(modal.entry.payment.paid_at)} の決済（${formatCurrency(modal.entry.payment.amount)}）の振り分け先を選んでください。この決済だけに適用されます。`}
          matters={routing.matters}
          successMessage="決済を割り当てました。"
          onSave={(value) =>
            saveStripePaymentAssignment({
              paymentId: modal.entry.payment.id,
              team: value.team,
              matterId: value.matterId,
            })
          }
        />
      )}
    </div>
  );
};

export default StripeUnassignedList;
