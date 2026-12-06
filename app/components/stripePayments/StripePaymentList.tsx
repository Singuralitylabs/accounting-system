"use client";

import {
  Anchor,
  Badge,
  Button,
  Checkbox,
  Group,
  Paper,
  SegmentedControl,
  SimpleGrid,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { usePathname, useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { formatCurrency, formatDateTimeToJp } from "@/app/utils/formatter";
import {
  DEFAULT_STRIPE_PAYMENT_FILTERS,
  filterStripePayments,
  itemNames,
  netAmount,
  refundedAmount,
  STRIPE_PAYMENT_KIND_LABELS,
  stripeDashboardUrl,
  summarizeStripePayments,
  type StripePaymentFilters,
  type StripePaymentKindFilter,
  type StripePaymentListRow,
} from "@/app/utils/stripePayment";
import {
  buildStripeMappingIndex,
  resolveStripePayment,
} from "@/app/utils/stripeAssignment";
import type { StripeRoutingData } from "@/app/utils/supabase/stripeAssignmentData";
import { saveStripePaymentAssignment } from "@/app/utils/supabase/stripeAssignments";
import { teamLabel } from "@/app/utils/constants";
import { CustomMonthPicker } from "../CustomMonthPicker";
import StripeAssignmentModal from "./StripeAssignmentModal";

type Props = {
  month: string; // "YYYY-MM" (JST)
  payments: StripePaymentListRow[];
  // Omitted while routing is paused: no assignment column or action.
  routing?: StripeRoutingData;
};

const KIND_OPTIONS: { value: StripePaymentKindFilter; label: string }[] = [
  { value: "all", label: "すべて" },
  { value: "one_time", label: "単発" },
  { value: "subscription", label: "サブスク" },
];

const DISPUTE_STATUS_LABELS: Record<string, string> = {
  won: "勝訴",
  lost: "敗訴",
};

const SummaryTile = ({
  label,
  value,
  note,
}: {
  label: string;
  value: string;
  note?: string;
}) => (
  <Paper withBorder p="sm" radius="md">
    <Text size="xs" c="dimmed">
      {label}
    </Text>
    <Text size="lg" fw={600}>
      {value}
    </Text>
    {note && (
      <Text size="xs" c="orange.8">
        {note}
      </Text>
    )}
  </Paper>
);

// Read-only list. The month lives in the URL (?month=) so the Server Component refetches it; the
// other filters are client-side over the month's rows.
const StripePaymentList = ({ month, payments, routing }: Props) => {
  const router = useRouter();
  const pathname = usePathname();
  const [filters, setFilters] = useState<StripePaymentFilters>(
    DEFAULT_STRIPE_PAYMENT_FILTERS,
  );
  const [assigning, setAssigning] = useState<StripePaymentListRow | null>(null);
  const mappingIndex = useMemo(
    () =>
      buildStripeMappingIndex(
        routing?.mappings ?? [],
        routing?.assignments ?? [],
      ),
    [routing],
  );

  const filtered = useMemo(
    () => filterStripePayments(payments, filters),
    [payments, filters],
  );
  const summary = useMemo(() => summarizeStripePayments(filtered), [filtered]);
  const isFiltered =
    filters.itemName.trim() !== "" ||
    filters.kind !== "all" ||
    filters.refundedOnly;

  const handleMonthChange = (selected: string | null) => {
    if (!selected || selected === month) return;
    router.push(`${pathname}?month=${selected}`);
  };

  return (
    <div className="px-4 pb-8">
      <Group align="flex-end" gap="md" className="mb-4" wrap="wrap">
        <CustomMonthPicker
          label="対象月（決済日）"
          placeholder="対象月を選択"
          value={month}
          onChange={handleMonthChange}
          withNavigation
          className="w-56"
        />
        <TextInput
          label="項目名"
          placeholder="項目名で絞り込み"
          value={filters.itemName}
          onChange={(event) => {
            const itemName = event.currentTarget.value;
            setFilters((prev) => ({ ...prev, itemName }));
          }}
          className="w-64"
        />
        <div>
          <Text size="sm" fw={500} mb={4}>
            種別
          </Text>
          <SegmentedControl
            data={KIND_OPTIONS}
            value={filters.kind}
            onChange={(value) =>
              setFilters((prev) => ({
                ...prev,
                kind: value as StripePaymentKindFilter,
              }))
            }
          />
        </div>
        <Checkbox
          label="返金ありのみ"
          checked={filters.refundedOnly}
          onChange={(event) => {
            const refundedOnly = event.currentTarget.checked;
            setFilters((prev) => ({ ...prev, refundedOnly }));
          }}
          className="pb-2"
        />
      </Group>

      <Text size="sm" c="dimmed" mb="xs">
        {isFiltered ? "絞り込み結果の合計" : "この月の合計"}（{summary.count}{" "}
        件）
      </Text>
      <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm" className="mb-4">
        <SummaryTile label="決済額" value={formatCurrency(summary.amount)} />
        <SummaryTile
          label="Stripe 手数料"
          value={formatCurrency(summary.fee)}
          note={
            summary.unknownFeeCount > 0
              ? `手数料未確定 ${summary.unknownFeeCount} 件を含まない`
              : undefined
          }
        />
        <SummaryTile label="返金額" value={formatCurrency(summary.refunded)} />
        <SummaryTile label="差引額" value={formatCurrency(summary.net)} />
      </SimpleGrid>

      {filtered.length === 0 ? (
        <Text c="dimmed" className="py-8 text-center">
          {payments.length === 0
            ? "この月の決済はありません。"
            : "条件に合う決済はありません。"}
        </Text>
      ) : (
        <Table.ScrollContainer minWidth={1300}>
          <Table
            verticalSpacing="sm"
            striped
            highlightOnHover
            className="whitespace-nowrap"
          >
            <Table.Thead>
              <Table.Tr>
                <Table.Th>決済日時</Table.Th>
                <Table.Th>顧客名</Table.Th>
                <Table.Th>項目名</Table.Th>
                <Table.Th>種別</Table.Th>
                <Table.Th className="text-right">決済額</Table.Th>
                <Table.Th className="text-right">手数料</Table.Th>
                <Table.Th className="text-right">返金額</Table.Th>
                <Table.Th className="text-right">差引額</Table.Th>
                <Table.Th>状態</Table.Th>
                {routing && <Table.Th>振り分け先</Table.Th>}
                <Table.Th>Stripe</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {filtered.map((payment) => {
                const refunded = refundedAmount(payment);
                const url = stripeDashboardUrl(payment);
                const resolution = resolveStripePayment(
                  { id: payment.id, items: payment.stripe_payment_items },
                  mappingIndex,
                );
                return (
                  <Table.Tr key={payment.id}>
                    <Table.Td>{formatDateTimeToJp(payment.paid_at)}</Table.Td>
                    <Table.Td>{payment.customer_name ?? "-"}</Table.Td>
                    <Table.Td className="whitespace-normal">
                      {itemNames(payment).map((name, index) => (
                        <div key={index}>{name}</div>
                      ))}
                    </Table.Td>
                    <Table.Td>
                      {STRIPE_PAYMENT_KIND_LABELS[payment.kind] ?? payment.kind}
                    </Table.Td>
                    <Table.Td className="text-right">
                      {formatCurrency(payment.amount)}
                    </Table.Td>
                    <Table.Td className="text-right">
                      {formatCurrency(payment.fee)}
                    </Table.Td>
                    <Table.Td className="text-right">
                      {refunded > 0 ? formatCurrency(refunded) : "-"}
                    </Table.Td>
                    <Table.Td className="text-right">
                      {formatCurrency(netAmount(payment))}
                    </Table.Td>
                    <Table.Td>
                      <Group gap={4}>
                        {refunded >= payment.amount && payment.amount > 0 ? (
                          <Badge color="gray" variant="light">
                            全額返金
                          </Badge>
                        ) : refunded > 0 ? (
                          <Badge color="yellow" variant="light">
                            一部返金
                          </Badge>
                        ) : (
                          <Badge color="green" variant="light">
                            支払い済み
                          </Badge>
                        )}
                        {payment.stripe_disputes.map((dispute) => (
                          <Badge key={dispute.id} color="red" variant="light">
                            チャージバック
                            {DISPUTE_STATUS_LABELS[dispute.status]
                              ? `（${DISPUTE_STATUS_LABELS[dispute.status]}）`
                              : ""}
                          </Badge>
                        ))}
                        {!payment.livemode && (
                          <Badge color="violet" variant="outline">
                            テスト
                          </Badge>
                        )}
                      </Group>
                    </Table.Td>
                    {routing && (
                      <Table.Td className="whitespace-normal">
                        <Group gap={4} wrap="nowrap">
                          {resolution.status === "assigned" ? (
                            <Text size="sm">
                              {teamLabel(resolution.target.team)}
                              {resolution.via === "payment" && (
                                <Text span size="xs" c="dimmed">
                                  {" "}
                                  （個別）
                                </Text>
                              )}
                            </Text>
                          ) : (
                            <Badge color="yellow" variant="light">
                              未振り分け
                            </Badge>
                          )}
                          <Button
                            size="compact-xs"
                            variant="subtle"
                            onClick={() => setAssigning(payment)}
                          >
                            個別に割り当て
                          </Button>
                        </Group>
                      </Table.Td>
                    )}
                    <Table.Td>
                      {url ? (
                        <Anchor
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          size="sm"
                        >
                          開く
                        </Anchor>
                      ) : (
                        "-"
                      )}
                    </Table.Td>
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}

      {assigning && (
        <StripeAssignmentModal
          key={assigning.id}
          opened
          onClose={() => setAssigning(null)}
          title="決済を個別に割り当て"
          description={`${formatDateTimeToJp(assigning.paid_at)} の決済（${formatCurrency(assigning.amount)}）の振り分け先を選んでください。振り分け表より優先し、この決済だけに適用されます。解除は「振り分け表」タブから行えます。`}
          initial={mappingIndex.byPayment.get(assigning.id)}
          successMessage="決済を割り当てました。"
          onSave={(value) =>
            saveStripePaymentAssignment({
              paymentId: assigning.id,
              team: value.team,
              // Saving clears a stored matter: matter linking is not offered in the UI.
              matterId: null,
            })
          }
        />
      )}
    </div>
  );
};

export default StripePaymentList;
