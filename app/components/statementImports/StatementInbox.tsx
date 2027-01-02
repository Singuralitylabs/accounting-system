"use client";

import {
  Badge,
  Button,
  Checkbox,
  Group,
  LoadingOverlay,
  NumberInput,
  Pagination,
  Paper,
  Select,
  Table,
  Text,
  TextInput,
} from "@mantine/core";
import { useState } from "react";
import { useClosedMonths } from "@/app/hooks/useClosedMonths";
import { useStatementWrite } from "@/app/hooks/useStatementWrite";
import { confirmAction } from "@/app/utils/confirmAction";
import {
  ORG_WIDE_TEAM_LABEL,
  teamFromLabel,
  teamLabel,
} from "@/app/utils/constants";
import { formatCurrency, formatDateToJp } from "@/app/utils/formatter";
import { notifyError } from "@/app/utils/notify";
import {
  CLOSED_MONTH_LOCK_MESSAGE,
  isClosedMonth,
} from "@/app/utils/profitLossClosing";
import {
  TAX_RATE_OPTIONS,
  isTaxRate,
  taxExcludedAmount,
  toRegistration,
  validateDraft,
  type InboxDraft,
} from "@/app/utils/statementInbox";
import {
  bookedAmount,
  canLink,
  linkDifference,
  linkKey,
  toStatementLink,
  validateLink,
  type LinkDraft,
  type LinkSuggestion,
  type LinkableCost,
} from "@/app/utils/statementRecurring";
import { withCurrent } from "@/app/utils/selectData";
import type {
  InboxRow,
  StatementSource,
} from "@/app/utils/supabase/statementImportData";
import {
  approveStatementItems,
  setStatementItemsExcluded,
} from "@/app/utils/supabase/statementImports";
import { CustomDatePicker } from "../CustomDatePicker";
import StatementImportModal from "./StatementImportModal";
import StatementLinkFields from "./StatementLinkFields";

type Props = {
  rows: InboxRow[];
  recurringCosts: LinkableCost[];
  sources: StatementSource[];
  incomeCategoryList: string[];
  expenseCategoryList: string[];
  paymentMethodList: string[];
  teamList: string[];
  memberList: { value: string; label: string }[];
};

// Each row holds several selects; more rows than this make typing sluggish.
const PAGE_SIZE = 50;

// 分類 to 決済方法.
const ENTRY_COLUMN_COUNT = 8;

// Where an approved line goes. "対象外" is a button of its own because it needs no input.
type Destination = "entry" | "link";
const DESTINATION_OPTIONS: { value: Destination; label: string }[] = [
  { value: "entry", label: "経理追加収支に追加" },
  { value: "link", label: "定期費用の支払い" },
];

const LINK_BASIS_LABELS: Record<LinkSuggestion["basis"], string> = {
  past: "前回と同じ定期費用",
  name: "名前が定期費用と一致",
  amount: "金額が定期費用と一致",
};

const StatementInbox = ({
  rows,
  recurringCosts,
  sources,
  incomeCategoryList,
  expenseCategoryList,
  paymentMethodList,
  teamList,
  memberList,
}: Props) => {
  const { run, isPending } = useStatementWrite();
  const {
    closedMonths,
    isLoading: isClosedLoading,
    isError: isClosedError,
  } = useClosedMonths();
  const [isImportOpen, setIsImportOpen] = useState(false);
  // Edits and check marks are kept by line id on top of the server's suggestions, so they survive a
  // refresh after some of the lines were approved.
  const [edits, setEdits] = useState<Record<number, Partial<InboxDraft>>>({});
  const [destinations, setDestinations] = useState<Record<number, Destination>>(
    {},
  );
  const [linkEdits, setLinkEdits] = useState<Record<number, LinkDraft>>({});
  const [checks, setChecks] = useState<Record<number, boolean>>({});

  const [page, setPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  // Approving lines can remove the last page.
  const currentPage = Math.min(page, pageCount);
  // Approval covers only the page on screen, so nothing is approved unseen.
  const pageRows = rows.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );

  const costById = new Map(recurringCosts.map((cost) => [cost.id, cost]));
  // Two lines for the same month of a recurring cost: the one selected first on the page takes it.
  const claimedKeys = new Set<string>();
  const viewRows = pageRows.map((row) => {
    const { item, suggestion, link } = row;
    const draft: InboxDraft = { ...suggestion.draft, ...edits[item.id] };
    const linkDraft: LinkDraft = linkEdits[item.id] ?? {
      recurringCostId: link?.recurringCostId ?? null,
      month: link?.month ?? null,
      taxRate: link?.taxRate ?? suggestion.draft.taxRate,
      adjustActual: false,
    };
    const isLinkable = canLink(item) && recurringCosts.length > 0;
    const isLink =
      isLinkable &&
      (destinations[item.id] ?? (link ? "link" : "entry")) === "link";
    const cost =
      linkDraft.recurringCostId === null
        ? undefined
        : costById.get(linkDraft.recurringCostId);
    const isLinkMonthClosed = isClosedMonth(
      closedMonths,
      linkDraft.month && `${linkDraft.month}-01`,
    );
    const problem = isLink
      ? validateLink(linkDraft, cost, claimedKeys)
      : (validateDraft(item, draft) ??
        (isClosedMonth(closedMonths, draft.entryDate)
          ? CLOSED_MONTH_LOCK_MESSAGE
          : null));
    const hasDifference =
      isLink &&
      !!cost &&
      !!linkDraft.month &&
      linkDifference(
        item.amount,
        linkDraft.taxRate,
        bookedAmount(cost, linkDraft.month),
      ) !== 0;
    const warnings = isLink ? row.linkWarnings : row.warnings;
    const isSuggestedLink =
      link?.recurringCostId === linkDraft.recurringCostId &&
      link?.month === linkDraft.month;
    // Only lines that need no judgement start checked. A hand-entered entry (basis manual) does not tell
    // the tax rate.
    const isReady =
      !problem &&
      warnings.length === 0 &&
      (isLink
        ? !!link?.isReady &&
          isSuggestedLink &&
          !hasDifference &&
          // The closed figure may differ from the master the amount was compared with.
          !isLinkMonthClosed
        : suggestion.basis === "past" &&
          !suggestion.previouslyExcluded &&
          suggestion.checks.length === 0);
    const isChecked = !problem && (checks[item.id] ?? isReady);
    // Linking by mistake drops a real expense from the P&L, so a preselected link that is not certain has
    // to be selected on its own, not through the header check box.
    const needsOwnCheck =
      isLink &&
      !isReady &&
      destinations[item.id] === undefined &&
      linkEdits[item.id] === undefined;
    if (isLink && isChecked && cost && linkDraft.month) {
      claimedKeys.add(linkKey(cost.id, linkDraft.month));
    }
    return {
      item,
      suggestion,
      draft,
      linkDraft: {
        ...linkDraft,
        adjustActual:
          linkDraft.adjustActual && hasDifference && !isLinkMonthClosed,
      },
      isLinkable,
      isLink,
      isLinkMonthClosed,
      hasDifference,
      linkBasis: link && isSuggestedLink ? LINK_BASIS_LABELS[link.basis] : null,
      needsMonthCheck: isLink && isSuggestedLink && !!link?.needsMonthCheck,
      warnings,
      problem,
      isReady,
      isChecked,
      needsOwnCheck,
    };
  });
  const checkedRows = viewRows.filter((row) => row.isChecked);
  const selectableRows = viewRows.filter(
    (row) => !row.problem && (row.isChecked || !row.needsOwnCheck),
  );
  const readyCount = viewRows.filter((row) => row.isReady).length;
  // Approval waits for the closed months; the DB rejects closed months anyway.
  const canApprove =
    checkedRows.length > 0 && !isClosedLoading && !isClosedError && !isPending;

  const editDraft = (id: number, updates: Partial<InboxDraft>) =>
    setEdits((prev) => ({ ...prev, [id]: { ...prev[id], ...updates } }));

  const handleApprove = async () => {
    const problemRow = checkedRows.find((row) => row.problem);
    if (problemRow?.problem) {
      notifyError(problemRow.problem);
      return;
    }
    const entryRows = checkedRows.filter((row) => !row.isLink);
    const linkRows = checkedRows.filter((row) => row.isLink);
    const adjustCount = linkRows.filter(
      (row) => row.linkDraft.adjustActual,
    ).length;
    const destinationLines = [
      entryRows.length > 0 &&
        `経理追加収支に登録し、損益計算書に反映：${entryRows.length} 件`,
      linkRows.length > 0 &&
        `定期費用の支払いとして結び付け（損益計算書には追加しない）：${linkRows.length} 件`,
      adjustCount > 0 &&
        `　うち、その月の実績額を明細に合わせる：${adjustCount} 件`,
    ]
      .filter((line) => !!line)
      .map((line) => `\n${line}`)
      .join("");
    // "Select all" also takes in lines that need a look, so they are counted before approval.
    const notes = [
      {
        label: "重複の疑いがある明細",
        count: checkedRows.filter((row) => row.warnings.length > 0).length,
      },
      {
        label: "前回は対象外にした支払先の明細",
        count: entryRows.filter((row) => row.suggestion.previouslyExcluded)
          .length,
      },
      {
        label: "手入力の登録をもとにした明細（税率は要確認）",
        count: entryRows.filter((row) => row.suggestion.basis === "manual")
          .length,
      },
      {
        label: "確認事項が表示されている明細",
        count:
          entryRows.filter((row) => row.suggestion.checks.length > 0).length +
          linkRows.filter((row) => row.needsMonthCheck).length,
      },
      {
        label: "定期費用と金額が違い、実績額を変えない明細",
        count: linkRows.filter(
          (row) => row.hasDifference && !row.linkDraft.adjustActual,
        ).length,
      },
    ]
      .filter(({ count }) => count > 0)
      .map(({ label, count }) => `\n${label}が ${count} 件含まれています。`)
      .join("");
    const confirmed = await confirmAction(
      `選択した ${checkedRows.length} 件を承認しますか？${destinationLines}${notes}`,
      { confirmLabel: "承認する" },
    );
    if (!confirmed) return;
    await run(
      () =>
        approveStatementItems({
          entries: entryRows.map((row) => toRegistration(row.item, row.draft)),
          links: linkRows.map((row) =>
            toStatementLink(row.item, row.linkDraft),
          ),
        }),
      `${checkedRows.length} 件を承認しました。`,
    );
  };

  const handleExclude = (id: number) =>
    run(
      () => setStatementItemsExcluded([id], true),
      "対象外にしました。「処理済み」から戻せます。",
    );

  return (
    <div className="px-4 pb-8 relative">
      <LoadingOverlay visible={isPending} />
      <Group justify="space-between" className="mb-4" align="flex-start">
        <Text size="sm" c="dimmed" className="max-w-3xl">
          カード・銀行の明細から作った登録候補です。承認した明細だけが経理追加収支に登録され、損益計算書に反映されます。分類・責任者・チームは、同じ支払先の前回の登録から自動で入ります。家賃など定期費用マスタにある支払いは「定期費用の支払い」を選ぶと、二重に計上されません。
        </Text>
        <Group gap="xs">
          <Button variant="outline" onClick={() => setIsImportOpen(true)}>
            明細を取り込む
          </Button>
          <Button disabled={!canApprove} onClick={handleApprove}>
            選択した {checkedRows.length} 件を承認
          </Button>
        </Group>
      </Group>
      {isClosedError && (
        <Text size="sm" c="red" mb="md">
          確定済みの月を確認できないため承認できません。ページを再読み込みしてください。
        </Text>
      )}

      {rows.length === 0 ? (
        <Paper withBorder radius="md" className="py-12 text-center">
          <Text c="dimmed">
            承認待ちの明細はありません。「明細を取り込む」からカード・銀行の CSV
            を取り込んでください。
          </Text>
        </Paper>
      ) : (
        <>
          <Text size="sm" mb="xs">
            承認待ち {rows.length} 件
            {pageCount > 1 && `（このページ ${pageRows.length} 件）`}
            ：確認のみでよい候補 {readyCount} 件・要確認{" "}
            {pageRows.length - readyCount} 件
          </Text>
          <Paper withBorder radius="md" className="overflow-x-auto">
            <Table verticalSpacing="sm" className="whitespace-nowrap">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th className="w-8">
                    <Checkbox
                      aria-label="このページの明細をすべて選択"
                      checked={
                        selectableRows.length > 0 &&
                        checkedRows.length === selectableRows.length
                      }
                      indeterminate={
                        checkedRows.length > 0 &&
                        checkedRows.length < selectableRows.length
                      }
                      disabled={selectableRows.length === 0}
                      onChange={(event) => {
                        const { checked } = event.currentTarget;
                        // Clearing covers unselectable lines too; otherwise they would come back
                        // checked once their problem is fixed.
                        const targets = checked ? selectableRows : viewRows;
                        setChecks((prev) => ({
                          ...prev,
                          ...Object.fromEntries(
                            targets.map(({ item }) => [item.id, checked]),
                          ),
                        }));
                      }}
                    />
                  </Table.Th>
                  <Table.Th className="min-w-56">明細</Table.Th>
                  <Table.Th className="min-w-56">判定</Table.Th>
                  <Table.Th className="min-w-52">処理</Table.Th>
                  <Table.Th className="min-w-36">分類</Table.Th>
                  <Table.Th className="min-w-48">内容</Table.Th>
                  <Table.Th className="min-w-36">チーム</Table.Th>
                  <Table.Th className="min-w-36">責任者</Table.Th>
                  <Table.Th className="min-w-28">税率</Table.Th>
                  <Table.Th className="min-w-32">金額（税別）</Table.Th>
                  <Table.Th className="min-w-36">計上日</Table.Th>
                  <Table.Th className="min-w-40">決済方法</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {viewRows.map(
                  ({
                    item,
                    draft,
                    suggestion,
                    linkDraft,
                    isLinkable,
                    isLink,
                    isLinkMonthClosed,
                    linkBasis,
                    needsMonthCheck,
                    warnings,
                    problem,
                    isReady,
                    isChecked,
                  }) => {
                    const isIncome = item.entryType === "income";
                    return (
                      <Table.Tr key={item.id}>
                        <Table.Td>
                          <Checkbox
                            aria-label={`${item.payee} を選択`}
                            checked={isChecked}
                            disabled={!!problem}
                            onChange={(event) => {
                              const { checked } = event.currentTarget;
                              setChecks((prev) => ({
                                ...prev,
                                [item.id]: checked,
                              }));
                            }}
                          />
                        </Table.Td>
                        <Table.Td>
                          <div className="whitespace-normal font-medium">
                            {item.payee}
                          </div>
                          <Text size="xs" c="dimmed">
                            {formatDateToJp(item.itemDate)}・{item.sourceName}
                          </Text>
                          <Text size="xs" component="div">
                            <Badge
                              size="xs"
                              variant="light"
                              color={isIncome ? "blue" : "gray"}
                            >
                              {isIncome ? "収入" : "支出"}
                            </Badge>{" "}
                            {formatCurrency(item.amount)}（税込）
                          </Text>
                        </Table.Td>
                        <Table.Td className="whitespace-normal">
                          {warnings.length > 0 ? (
                            <Badge color="red" variant="light">
                              重複の疑い
                            </Badge>
                          ) : (
                            <Badge
                              color={isReady ? "teal" : "yellow"}
                              variant="light"
                            >
                              {isReady ? "確認のみ" : "要確認"}
                            </Badge>
                          )}
                          {warnings.map((warning) => (
                            <Text key={warning} size="xs" c="red">
                              {warning}
                            </Text>
                          ))}
                          <Text size="xs" c="dimmed">
                            {isLink
                              ? linkBasis
                              : suggestion.previouslyExcluded
                                ? "前回は対象外にした支払先"
                                : suggestion.basis === "past"
                                  ? "前回と同じ支払先"
                                  : suggestion.basis === "manual"
                                    ? "経理追加収支に似た内容の登録あり"
                                    : "初めての支払先"}
                          </Text>
                          {(isLink
                            ? needsMonthCheck
                              ? ["対象月を確認してください"]
                              : []
                            : suggestion.checks
                          ).map((check) => (
                            <Text key={check} size="xs" c="orange">
                              {check}
                            </Text>
                          ))}
                          {problem && (
                            <Text size="xs" c="orange">
                              {problem}
                            </Text>
                          )}
                        </Table.Td>
                        <Table.Td>
                          {isLinkable && (
                            <Select
                              className="mb-1"
                              aria-label="処理"
                              data={DESTINATION_OPTIONS}
                              value={isLink ? "link" : "entry"}
                              allowDeselect={false}
                              onChange={(value) => {
                                setDestinations((prev) => ({
                                  ...prev,
                                  [item.id]: value as Destination,
                                }));
                                // A check mark was given to the other kind of approval.
                                setChecks(({ [item.id]: _, ...rest }) => rest);
                              }}
                            />
                          )}
                          <Button
                            size="xs"
                            variant="default"
                            disabled={isPending}
                            onClick={() => handleExclude(item.id)}
                          >
                            対象外にする
                          </Button>
                        </Table.Td>
                        {isLink ? (
                          <Table.Td colSpan={ENTRY_COLUMN_COUNT}>
                            <StatementLinkFields
                              item={item}
                              draft={linkDraft}
                              recurringCosts={recurringCosts}
                              isMonthClosed={isLinkMonthClosed}
                              onChange={(next) =>
                                setLinkEdits((prev) => ({
                                  ...prev,
                                  [item.id]: next,
                                }))
                              }
                            />
                          </Table.Td>
                        ) : (
                          <>
                            <Table.Td>
                              <Select
                                aria-label="分類"
                                placeholder="分類を選択"
                                data={withCurrent(
                                  isIncome
                                    ? incomeCategoryList
                                    : expenseCategoryList,
                                  draft.category,
                                )}
                                value={draft.category || null}
                                allowDeselect={false}
                                onChange={(value) =>
                                  editDraft(item.id, { category: value ?? "" })
                                }
                              />
                            </Table.Td>
                            <Table.Td>
                              <TextInput
                                aria-label="内容"
                                value={draft.description}
                                onChange={(event) =>
                                  editDraft(item.id, {
                                    description: event.currentTarget.value,
                                  })
                                }
                              />
                              {isIncome && (
                                <TextInput
                                  className="mt-1"
                                  aria-label="請求先"
                                  placeholder="請求先"
                                  value={draft.billingTarget ?? ""}
                                  onChange={(event) =>
                                    editDraft(item.id, {
                                      billingTarget: event.currentTarget.value,
                                    })
                                  }
                                />
                              )}
                            </Table.Td>
                            <Table.Td>
                              <Select
                                aria-label="チーム"
                                placeholder="チームを選択"
                                data={[
                                  ORG_WIDE_TEAM_LABEL,
                                  ...withCurrent(teamList, draft.team),
                                ]}
                                value={
                                  draft.team === undefined
                                    ? null
                                    : teamLabel(draft.team)
                                }
                                allowDeselect={false}
                                onChange={(value) =>
                                  editDraft(item.id, {
                                    team: teamFromLabel(value),
                                  })
                                }
                              />
                            </Table.Td>
                            <Table.Td>
                              <Select
                                aria-label="責任者"
                                placeholder="責任者を選択"
                                data={memberList}
                                searchable
                                value={
                                  draft.managerId
                                    ? String(draft.managerId)
                                    : null
                                }
                                allowDeselect={false}
                                onChange={(value) =>
                                  editDraft(item.id, {
                                    managerId: value ? Number(value) : null,
                                  })
                                }
                              />
                            </Table.Td>
                            <Table.Td>
                              <Select
                                aria-label="税率"
                                data={TAX_RATE_OPTIONS}
                                value={String(draft.taxRate)}
                                allowDeselect={false}
                                onChange={(value) => {
                                  const taxRate = Number(value);
                                  if (!isTaxRate(taxRate)) return;
                                  editDraft(item.id, {
                                    taxRate,
                                    netAmount: taxExcludedAmount(
                                      item.amount,
                                      taxRate,
                                    ),
                                  });
                                }}
                              />
                            </Table.Td>
                            <Table.Td>
                              <NumberInput
                                aria-label="金額（税別）"
                                thousandSeparator=","
                                prefix="¥"
                                allowDecimal={false}
                                value={draft.netAmount ?? ""}
                                onChange={(value) =>
                                  editDraft(item.id, {
                                    netAmount:
                                      typeof value === "number" ? value : null,
                                  })
                                }
                              />
                            </Table.Td>
                            <Table.Td>
                              <CustomDatePicker
                                placeholder="計上日"
                                value={draft.entryDate}
                                excludeDate={(date) =>
                                  isClosedMonth(closedMonths, date)
                                }
                                onChange={(date) =>
                                  editDraft(item.id, { entryDate: date })
                                }
                              />
                            </Table.Td>
                            <Table.Td>
                              {isIncome ? (
                                "-"
                              ) : (
                                <Select
                                  aria-label="決済方法"
                                  placeholder="決済方法を選択"
                                  data={withCurrent(
                                    paymentMethodList,
                                    draft.paymentMethod,
                                  )}
                                  value={draft.paymentMethod}
                                  allowDeselect={false}
                                  onChange={(value) =>
                                    editDraft(item.id, { paymentMethod: value })
                                  }
                                />
                              )}
                            </Table.Td>
                          </>
                        )}
                      </Table.Tr>
                    );
                  },
                )}
              </Table.Tbody>
            </Table>
          </Paper>
          {pageCount > 1 && (
            <Pagination
              className="mt-4"
              total={pageCount}
              value={currentPage}
              onChange={setPage}
            />
          )}
        </>
      )}

      {isImportOpen && (
        <StatementImportModal
          sources={sources}
          paymentMethodList={paymentMethodList}
          onClose={() => setIsImportOpen(false)}
        />
      )}
    </div>
  );
};

export default StatementInbox;
