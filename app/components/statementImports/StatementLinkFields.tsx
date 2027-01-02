"use client";

import { Checkbox, Group, Select, Text } from "@mantine/core";
import { formatCurrency, formatMonthLabel } from "@/app/utils/formatter";
import {
  TAX_RATE_OPTIONS,
  isTaxRate,
  matchingTaxRate,
  taxExcludedAmount,
  type InboxItem,
} from "@/app/utils/statementInbox";
import {
  bookedAmount,
  linkDifference,
  nearestPaymentMonth,
  paymentMonthsAround,
  type LinkDraft,
  type LinkableCost,
} from "@/app/utils/statementRecurring";

type Props = {
  item: InboxItem;
  draft: LinkDraft;
  recurringCosts: LinkableCost[];
  isMonthClosed: boolean;
  onChange: (draft: LinkDraft) => void;
};

// Inputs of an inbox line that settles a recurring cost.
const StatementLinkFields = ({
  item,
  draft,
  recurringCosts,
  isMonthClosed,
  onChange,
}: Props) => {
  const cost = recurringCosts.find(({ id }) => id === draft.recurringCostId);
  const booked = cost && draft.month ? bookedAmount(cost, draft.month) : null;
  const difference =
    booked === null ? 0 : linkDifference(item.amount, draft.taxRate, booked);

  // The comparison is with the month's booked amount, so the rate that fits it is the better guess. The
  // actual amount has to be asked for again.
  const selectMonth = (next: LinkableCost, month: string | null) =>
    onChange({
      recurringCostId: next.id,
      month,
      taxRate:
        (month
          ? matchingTaxRate(item.amount, bookedAmount(next, month))
          : null) ?? draft.taxRate,
      adjustActual: false,
    });

  return (
    <div className="whitespace-normal">
      <Group gap="xs">
        <Select
          className="w-64"
          aria-label="定期費用"
          placeholder="定期費用を選択"
          searchable
          data={recurringCosts.map(({ id, name }) => ({
            value: String(id),
            label: name,
          }))}
          value={cost ? String(cost.id) : null}
          allowDeselect={false}
          onChange={(value) => {
            const next = recurringCosts.find(({ id }) => String(id) === value);
            if (next)
              selectMonth(next, nearestPaymentMonth(next, item.itemDate));
          }}
        />
        <Select
          className="w-40"
          aria-label="対象月"
          placeholder="対象月を選択"
          disabled={!cost}
          data={
            cost
              ? paymentMonthsAround(cost, item.itemDate).map((month) => ({
                  value: month,
                  label: `${formatMonthLabel(month)}分`,
                }))
              : []
          }
          value={draft.month}
          allowDeselect={false}
          onChange={(month) => cost && selectMonth(cost, month)}
        />
        <Select
          className="w-32"
          aria-label="税率"
          data={TAX_RATE_OPTIONS}
          value={String(draft.taxRate)}
          allowDeselect={false}
          onChange={(value) => {
            const taxRate = Number(value);
            if (isTaxRate(taxRate)) {
              onChange({ ...draft, taxRate, adjustActual: false });
            }
          }}
        />
      </Group>
      {booked !== null && (
        <Text size="xs" mt={4} c={difference === 0 ? "dimmed" : "orange"}>
          {difference === 0
            ? `損益計算書の ${formatCurrency(booked)}（税別）と一致します`
            : `明細 ${formatCurrency(taxExcludedAmount(item.amount, draft.taxRate))}・損益計算書 ${formatCurrency(booked)}（税別）・差額 ${formatCurrency(difference)}`}
        </Text>
      )}
      {difference !== 0 && (
        <Checkbox
          size="xs"
          mt={4}
          label="実績額を明細に合わせる（この月だけ）"
          description={
            isMonthClosed
              ? "確定済みの月のため、実績額は変えられません"
              : undefined
          }
          disabled={isMonthClosed}
          checked={draft.adjustActual && !isMonthClosed}
          onChange={(event) =>
            onChange({ ...draft, adjustActual: event.currentTarget.checked })
          }
        />
      )}
    </div>
  );
};

export default StatementLinkFields;
