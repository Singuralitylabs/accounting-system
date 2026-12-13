"use client";

import {
  Anchor,
  Badge,
  Button,
  Group,
  Paper,
  SimpleGrid,
  Table,
  Text,
} from "@mantine/core";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMemo } from "react";
import { formatCurrency, formatDateTimeToJp } from "@/app/utils/formatter";
import { downloadCsv } from "@/app/utils/csv";
import {
  buildPayoutPaymentIndex,
  formatPayoutDate,
  isDepositedPayout,
  linkedPaymentOf,
  payoutBreakdown,
  payoutDetailState,
  payoutTransactionItemName,
  payoutTransactionLabel,
  stripePayoutsCsv,
  stripePayoutStatusLabel,
  sumBreakdowns,
  type PayoutBreakdown,
  type PayoutPaymentIndex,
  type StripePayoutLinkedPayment,
  type StripePayoutListRow,
  type StripePayoutSourceLink,
} from "@/app/utils/stripePayout";
import { CustomMonthPicker } from "../CustomMonthPicker";

type Props = {
  month: string; // "YYYY-MM" (JST, arrival date)
  payouts: StripePayoutListRow[];
  linkedPayments: StripePayoutLinkedPayment[];
  sourceLinks: StripePayoutSourceLink[];
};

const STATUS_COLORS: Record<string, string> = {
  paid: "green",
  pending: "gray",
  in_transit: "blue",
  canceled: "gray",
  failed: "red",
};

const Tile = ({ label, value }: { label: string; value: string }) => (
  <Paper withBorder p="sm" radius="md">
    <Text size="xs" c="dimmed">
      {label}
    </Text>
    <Text size="lg" fw={600}>
      {value}
    </Text>
  </Paper>
);

const BreakdownTiles = ({ breakdown }: { breakdown: PayoutBreakdown }) => (
  <SimpleGrid cols={{ base: 2, sm: 6 }} spacing="sm">
    <Tile label="決済額" value={formatCurrency(breakdown.charges)} />
    <Tile label="返金" value={formatCurrency(breakdown.refunds)} />
    <Tile label="チャージバック" value={formatCurrency(breakdown.disputes)} />
    <Tile
      label="Stripe 手数料"
      // Avoid "-￥0": -0 formats with a minus sign.
      value={formatCurrency(breakdown.fees === 0 ? 0 : -breakdown.fees)}
    />
    <Tile label="調整・その他" value={formatCurrency(breakdown.adjustments)} />
    <Tile label="入金額（内訳の合計）" value={formatCurrency(breakdown.net)} />
  </SimpleGrid>
);

const DETAIL_NOTES = {
  manual: "手動の入金のため、Stripe に入金ごとの内訳がありません。",
  pending:
    "Stripe が入金の照合を終えると内訳が表示されます（通常は入金日の前後）。",
  unavailable: "Stripe がこの入金の内訳を作成しないため、内訳はありません。",
  unsynced:
    "内訳を取り込めていません。開発者に取り込み（バックフィル）を依頼してください。",
  mismatch:
    "内訳の合計が入金額と一致しません。Stripe ダッシュボードで入金の内訳を確認してください。",
} as const;

const PayoutCard = ({
  payout,
  index,
}: {
  payout: StripePayoutListRow;
  index: PayoutPaymentIndex;
}) => {
  const state = payoutDetailState(payout);
  const breakdown = payoutBreakdown(payout.transactions);
  const dashboardBase = payout.livemode
    ? "https://dashboard.stripe.com"
    : "https://dashboard.stripe.com/test";
  return (
    <Paper withBorder p="md" radius="md" className="mb-4">
      <Group justify="space-between" mb="sm" wrap="wrap">
        <Group gap="sm">
          <Text fw={600}>入金日 {formatPayoutDate(payout.arrival_at)}</Text>
          <Badge color={STATUS_COLORS[payout.status] ?? "gray"} variant="light">
            {stripePayoutStatusLabel(payout.status)}
          </Badge>
          {!payout.livemode && (
            <Badge color="violet" variant="outline">
              テスト
            </Badge>
          )}
        </Group>
        <Group gap="md">
          <Text fw={600}>入金額 {formatCurrency(payout.amount)}</Text>
          <Anchor
            href={`${dashboardBase}/payouts/${payout.id}`}
            target="_blank"
            rel="noopener noreferrer"
            size="sm"
          >
            Stripe で開く
          </Anchor>
        </Group>
      </Group>
      {payout.failure_message && (
        <Text size="sm" c="red" mb="sm">
          失敗の理由: {payout.failure_message}
        </Text>
      )}
      {!isDepositedPayout(payout) && (
        <Text size="sm" c="dimmed" mb="sm">
          口座に入金されていないため、月の合計には含めません（Stripe
          が後日の入金で改めて支払います）。
        </Text>
      )}
      {state !== "complete" && (
        <Text
          size="sm"
          c={state === "mismatch" || state === "unsynced" ? "red" : "dimmed"}
          mb="sm"
        >
          {DETAIL_NOTES[state]}
        </Text>
      )}
      {payout.transactions.length > 0 && (
        <>
          <BreakdownTiles breakdown={breakdown} />
          <Table.ScrollContainer minWidth={1000} className="mt-3">
            <Table
              verticalSpacing="xs"
              striped
              highlightOnHover
              className="whitespace-nowrap"
              aria-label={`${formatPayoutDate(payout.arrival_at)} の入金の内訳`}
            >
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>取引日時</Table.Th>
                  <Table.Th>区分</Table.Th>
                  <Table.Th>顧客名</Table.Th>
                  <Table.Th>項目名・説明</Table.Th>
                  <Table.Th className="text-right">金額</Table.Th>
                  <Table.Th className="text-right">手数料</Table.Th>
                  <Table.Th className="text-right">差引額</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {payout.transactions.map((t) => {
                  const payment = linkedPaymentOf(t, index);
                  return (
                    <Table.Tr key={t.id}>
                      <Table.Td>{formatDateTimeToJp(t.transacted_at)}</Table.Td>
                      <Table.Td>{payoutTransactionLabel(t)}</Table.Td>
                      <Table.Td>{payment?.customer_name ?? "-"}</Table.Td>
                      <Table.Td className="whitespace-normal">
                        {payoutTransactionItemName(t, payment) ?? "-"}
                      </Table.Td>
                      <Table.Td className="text-right">
                        {formatCurrency(t.amount)}
                      </Table.Td>
                      <Table.Td className="text-right">
                        {t.fee !== 0 ? formatCurrency(-t.fee) : "-"}
                      </Table.Td>
                      <Table.Td className="text-right">
                        {formatCurrency(t.net)}
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </Table.ScrollContainer>
        </>
      )}
    </Paper>
  );
};

// Read-only. The month (arrival date, JST) lives in the URL (?month=) so the Server Component refetches it.
const StripePayoutList = ({
  month,
  payouts,
  linkedPayments,
  sourceLinks,
}: Props) => {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const index = useMemo(
    () => buildPayoutPaymentIndex(linkedPayments, sourceLinks),
    [linkedPayments, sourceLinks],
  );
  const deposited = useMemo(() => payouts.filter(isDepositedPayout), [payouts]);
  const total = useMemo(
    () => sumBreakdowns(deposited.map((p) => payoutBreakdown(p.transactions))),
    [deposited],
  );
  const payoutTotal = deposited.reduce((sum, p) => sum + p.amount, 0);
  // Deposited payouts whose breakdown is missing make the tiles fall short of the header total.
  const withoutBreakdown = deposited.filter(
    (p) => payoutDetailState(p) !== "complete" && p.transactions.length === 0,
  ).length;

  const handleMonthChange = (selected: string | null) => {
    if (!selected || selected === month) return;
    // Keep the list tab's ?item= / ?view= so they survive a trip through this tab.
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", "payouts");
    params.set("month", selected);
    router.push(`${pathname}?${params.toString()}`);
  };

  return (
    <div className="px-4 pb-8">
      <Group align="flex-end" justify="space-between" className="mb-4">
        <CustomMonthPicker
          label="対象月（入金日）"
          placeholder="対象月を選択"
          value={month}
          onChange={handleMonthChange}
          withNavigation
          className="w-56"
        />
        <Button
          size="xs"
          variant="light"
          disabled={payouts.length === 0}
          onClick={() =>
            downloadCsv(
              `stripe-payouts-${month}.csv`,
              stripePayoutsCsv(payouts, index),
            )
          }
        >
          入金の内訳を CSV で出力
        </Button>
      </Group>

      <Text size="sm" c="dimmed" mb="md">
        Stripe
        から協会の口座への入金と、その入金に含まれる決済・返金・手数料・調整の内訳です。入金額は内訳の差引額の合計です（Stripe
        手数料は決済ごとに差し引かれます）。
      </Text>

      {payouts.length === 0 ? (
        <Text c="dimmed" className="py-8 text-center">
          この月の入金はありません。
        </Text>
      ) : (
        <>
          {/* With a single deposit the month total repeats that payout's own breakdown. */}
          {deposited.length >= 2 && (
            <>
              <Text size="sm" c="dimmed" mb="xs">
                この月の合計（入金 {deposited.length} 件、入金額{" "}
                {formatCurrency(payoutTotal)}。失敗・取り消しの入金を除く）
              </Text>
              <div className="mb-6">
                <BreakdownTiles breakdown={total} />
                {withoutBreakdown > 0 && (
                  <Text size="xs" c="orange.8" mt="xs">
                    内訳を取得できていない入金 {withoutBreakdown}{" "}
                    件は、内訳の合計に含まれていません。
                  </Text>
                )}
              </div>
            </>
          )}
          {payouts.map((payout) => (
            <PayoutCard key={payout.id} payout={payout} index={index} />
          ))}
        </>
      )}
    </div>
  );
};

export default StripePayoutList;
