"use client";

import {
  Anchor,
  Badge,
  Button,
  Checkbox,
  Group,
  Paper,
  SegmentedControl,
  Select,
  SimpleGrid,
  Table,
  Text,
} from "@mantine/core";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatCurrency, formatDateTimeToJp } from "@/app/utils/formatter";
import {
  consumptionTax,
  DEFAULT_STRIPE_PAYMENT_FILTERS,
  filterStripePayments,
  isStripeComputedTax,
  itemNames,
  netAmount,
  refundedAmount,
  STRIPE_PAYMENT_KIND_LABELS,
  stripeDashboardUrl,
  stripePaymentsCsv,
  stripeItemNameOptions,
  summarizeStripePayments,
  summarizeStripePaymentsByItem,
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
import { downloadCsv } from "@/app/utils/csv";
import { CustomMonthPicker } from "../CustomMonthPicker";
import StripeAssignmentModal from "./StripeAssignmentModal";

type Props = {
  month: string; // "YYYY-MM" (JST)
  payments: StripePaymentListRow[];
  // Omitted while routing is paused: no assignment column or action.
  routing?: StripeRoutingData;
};

type ListView = "payments" | "items";

const resolveListView = (value: string | null): ListView =>
  value === "items" ? "items" : "payments";

const VIEW_OPTIONS: { value: ListView; label: string }[] = [
  { value: "payments", label: "決済の明細" },
  { value: "items", label: "項目名別の集計" },
];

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
// other filters are client-side over the month's rows. The item name and the view are also mirrored to
// ?item= / ?view= so they survive a month change, via history.replaceState (Next.js syncs it without
// refetching the page). They are read from useSearchParams, not server props: back / forward restores
// the cached server tree of that entry, whose props predate any replaceState.
const StripePaymentList = ({ month, payments, routing }: Props) => {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [filters, setFilters] = useState<StripePaymentFilters>(() => ({
    ...DEFAULT_STRIPE_PAYMENT_FILTERS,
    itemName: searchParams.get("item") ?? "",
  }));
  const [view, setView] = useState<ListView>(() =>
    resolveListView(searchParams.get("view")),
  );
  // Follow the URL when history moves between entries that share the Suspense key (no remount).
  const itemParam = searchParams.get("item") ?? "";
  const viewParam = resolveListView(searchParams.get("view"));
  useEffect(() => {
    setFilters((prev) =>
      prev.itemName === itemParam ? prev : { ...prev, itemName: itemParam },
    );
  }, [itemParam]);
  useEffect(() => {
    setView(viewParam);
  }, [viewParam]);
  // Clicking an item unmounts the per-item table; move focus to the payment list it opens.
  const paymentListRef = useRef<HTMLDivElement>(null);
  const [focusPaymentList, setFocusPaymentList] = useState(false);
  useEffect(() => {
    if (!focusPaymentList) return;
    paymentListRef.current?.focus();
    setFocusPaymentList(false);
  }, [focusPaymentList]);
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
  // The item filter is left out of the per-item view so every item stays listed; kind / refunded-only
  // still apply. Its totals use the same rows so they match the table.
  const withoutItemFilter = useMemo(
    () => filterStripePayments(payments, { ...filters, itemName: "" }),
    [payments, filters],
  );
  const summaryRows = view === "items" ? withoutItemFilter : filtered;
  const summary = useMemo(
    () => summarizeStripePayments(summaryRows),
    [summaryRows],
  );
  const itemOptions = useMemo(() => {
    const options = stripeItemNameOptions(payments);
    // Keep a selection carried over from another month visible even when this month lacks it.
    return filters.itemName !== "" && !options.includes(filters.itemName)
      ? [filters.itemName, ...options]
      : options;
  }, [payments, filters.itemName]);
  const itemSummaries = useMemo(
    () => summarizeStripePaymentsByItem(withoutItemFilter),
    [withoutItemFilter],
  );
  const isFiltered =
    (view === "payments" && filters.itemName !== "") ||
    filters.kind !== "all" ||
    filters.refundedOnly;

  const handleMonthChange = (selected: string | null) => {
    if (!selected || selected === month) return;
    const params = new URLSearchParams({ month: selected });
    if (filters.itemName !== "") params.set("item", filters.itemName);
    if (view === "items") params.set("view", view);
    router.push(`${pathname}?${params.toString()}`);
  };

  // "" / default values are removed from the URL.
  const replaceQuery = (updates: Record<"item" | "view", string>) => {
    const params = new URLSearchParams(window.location.search);
    Object.entries(updates).forEach(([key, value]) => {
      if (value === "") {
        params.delete(key);
      } else {
        params.set(key, value);
      }
    });
    const query = params.toString();
    window.history.replaceState(
      null,
      "",
      query ? `${pathname}?${query}` : pathname,
    );
  };

  const selectItemName = (itemName: string) => {
    setFilters((prev) => ({ ...prev, itemName }));
    replaceQuery({ item: itemName, view: view === "items" ? view : "" });
  };

  const changeView = (next: ListView) => {
    setView(next);
    replaceQuery({
      item: filters.itemName,
      view: next === "items" ? next : "",
    });
  };

  const openItemPayments = (itemName: string) => {
    setFilters((prev) => ({ ...prev, itemName }));
    setView("payments");
    replaceQuery({ item: itemName, view: "" });
    setFocusPaymentList(true);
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
        <Select
          label="項目名"
          placeholder="すべての項目名"
          data={itemOptions}
          value={filters.itemName === "" ? null : filters.itemName}
          onChange={(value) => selectItemName(value ?? "")}
          searchable
          clearable
          nothingFoundMessage="該当する項目名はありません"
          clearButtonProps={{ "aria-label": "項目名の選択を解除" }}
          className="w-80"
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

      <Group justify="space-between" align="flex-end" mb="xs">
        <Text size="sm" c="dimmed">
          {isFiltered ? "絞り込み結果の合計" : "この月の合計"}（{summary.count}{" "}
          件）
        </Text>
        <Button
          size="xs"
          variant="light"
          disabled={summaryRows.length === 0}
          // Same rows as the totals: in the per-item view the item filter is not applied.
          onClick={() =>
            downloadCsv(
              `stripe-payments-${month}.csv`,
              stripePaymentsCsv(summaryRows),
            )
          }
        >
          決済の明細を CSV で出力
        </Button>
      </Group>
      <SimpleGrid cols={{ base: 2, sm: 5 }} spacing="sm" className="mb-2">
        <SummaryTile label="決済額" value={formatCurrency(summary.amount)} />
        <SummaryTile label="うち消費税" value={formatCurrency(summary.tax)} />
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
      <Text size="xs" c="dimmed" mb="md">
        消費税は決済額を税込（10%）として算出しています（決済額 × 10/110、1
        円未満切り捨て。返金は差し引きません）。Stripe
        で税額を計算した決済は、その税額を「（Stripe）」付きで表示します。
      </Text>

      <SegmentedControl
        data={VIEW_OPTIONS}
        value={view}
        onChange={(value) => changeView(resolveListView(value))}
        aria-label="表示の切り替え"
        className="mb-3"
      />

      {view === "items" ? (
        itemSummaries.length === 0 ? (
          <Text c="dimmed" className="py-8 text-center">
            {payments.length === 0
              ? "この月の決済はありません。"
              : "条件に合う決済はありません。"}
          </Text>
        ) : (
          <>
            <Text size="sm" c="dimmed" mb="xs">
              項目名を選ぶと、その項目名の決済の明細を表示します。
            </Text>
            <Table.ScrollContainer minWidth={900}>
              <Table verticalSpacing="sm" highlightOnHover>
                <Table.Thead>
                  <Table.Tr>
                    <Table.Th>項目名</Table.Th>
                    <Table.Th className="text-right">件数</Table.Th>
                    <Table.Th className="text-right">決済額</Table.Th>
                    <Table.Th className="text-right">消費税</Table.Th>
                    <Table.Th className="text-right">手数料</Table.Th>
                    <Table.Th className="text-right">返金額</Table.Th>
                    <Table.Th className="text-right">差引額</Table.Th>
                  </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {itemSummaries.map((row) => (
                    <Table.Tr
                      key={row.itemName}
                      bg={
                        row.itemName === filters.itemName
                          ? "var(--mantine-color-blue-light)"
                          : undefined
                      }
                    >
                      <Table.Td>
                        <Anchor
                          component="button"
                          type="button"
                          size="sm"
                          className="text-left"
                          aria-current={
                            row.itemName === filters.itemName
                              ? "true"
                              : undefined
                          }
                          onClick={() => openItemPayments(row.itemName)}
                        >
                          {row.itemName}
                        </Anchor>
                      </Table.Td>
                      <Table.Td className="text-right">{row.count}</Table.Td>
                      <Table.Td className="text-right">
                        {formatCurrency(row.amount)}
                      </Table.Td>
                      <Table.Td className="text-right">
                        {formatCurrency(row.tax)}
                      </Table.Td>
                      <Table.Td className="text-right">
                        {formatCurrency(row.fee)}
                        {row.unknownFeeCount > 0 && (
                          <Text span size="xs" c="orange.8">
                            {" "}
                            （未確定 {row.unknownFeeCount} 件）
                          </Text>
                        )}
                      </Table.Td>
                      <Table.Td className="text-right">
                        {row.refunded > 0 ? formatCurrency(row.refunded) : "-"}
                      </Table.Td>
                      <Table.Td className="text-right">
                        {formatCurrency(row.net)}
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            </Table.ScrollContainer>
          </>
        )
      ) : (
        <div
          ref={paymentListRef}
          tabIndex={-1}
          role="region"
          aria-label="決済一覧"
          className="focus:outline-none"
        >
          {filtered.length === 0 ? (
            <Text c="dimmed" className="py-8 text-center">
              {payments.length === 0
                ? "この月の決済はありません。"
                : "条件に合う決済はありません。"}
            </Text>
          ) : (
            <Table.ScrollContainer minWidth={1400}>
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
                    <Table.Th className="text-right">消費税</Table.Th>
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
                        <Table.Td>
                          {formatDateTimeToJp(payment.paid_at)}
                        </Table.Td>
                        <Table.Td>{payment.customer_name ?? "-"}</Table.Td>
                        <Table.Td className="whitespace-normal">
                          {itemNames(payment).map((name, index) => (
                            <div key={index}>{name}</div>
                          ))}
                        </Table.Td>
                        <Table.Td>
                          {STRIPE_PAYMENT_KIND_LABELS[payment.kind] ??
                            payment.kind}
                        </Table.Td>
                        <Table.Td className="text-right">
                          {formatCurrency(payment.amount)}
                        </Table.Td>
                        <Table.Td className="text-right">
                          {formatCurrency(consumptionTax(payment))}
                          {isStripeComputedTax(payment) && (
                            <Text span size="xs" c="dimmed">
                              {" "}
                              （Stripe）
                            </Text>
                          )}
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
                            {refunded >= payment.amount &&
                            payment.amount > 0 ? (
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
                              <Badge
                                key={dispute.id}
                                color="red"
                                variant="light"
                              >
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
        </div>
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
