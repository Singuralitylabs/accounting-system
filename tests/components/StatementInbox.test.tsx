// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import StatementInbox from "@/app/components/statementImports/StatementInbox";
import { confirmAction } from "@/app/utils/confirmAction";
import { notifyError, notifySuccess } from "@/app/utils/notify";
import type {
  LinkSuggestion,
  LinkableCost,
} from "@/app/utils/statementRecurring";
import type { InboxRow } from "@/app/utils/supabase/statementImportData";
import { renderWithMantine } from "../testUtils/renderWithMantine";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  invalidateQueries: vi.fn(),
  approveStatementItems: vi.fn(),
  setStatementItemsExcluded: vi.fn(),
  importStatement: vi.fn(),
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: mocks.refresh }),
}));
vi.mock("@/app/hooks/useClosedMonths", () => ({
  useClosedMonths: () => ({
    closedMonths: new Set(["2026-10"]),
    isLoading: false,
    isError: false,
  }),
}));
vi.mock("@/app/utils/supabase/statementImports", () => ({
  approveStatementItems: mocks.approveStatementItems,
  setStatementItemsExcluded: mocks.setStatementItemsExcluded,
  importStatement: mocks.importStatement,
}));
vi.mock("@/app/utils/confirmAction", () => ({
  confirmAction: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/app/utils/notify", () =>
  import("@/tests/testUtils/mockNotify").then((m) => m.mockNotify()),
);

const row = (
  id: number,
  payee: string,
  overrides: {
    itemDate?: string;
    category?: string;
    basis?: "past" | "manual" | "none";
    warnings?: string[];
    checks?: string[];
    amount?: number;
    link?: Partial<LinkSuggestion>;
  } = {},
): InboxRow => ({
  item: {
    id,
    importId: 1,
    sourceId: 1,
    sourceName: "サンプルカード",
    sourceKind: "card",
    sourcePaymentMethod: "クレジットカード",
    entryType: "expense",
    itemDate: overrides.itemDate ?? "2026-12-05",
    payee,
    amount: overrides.amount ?? 1100,
  },
  suggestion: {
    draft: {
      category: overrides.category ?? "通信費",
      entryDate: overrides.itemDate ?? "2026-12-05",
      description: payee,
      billingTarget: null,
      managerId: 1,
      team: "事務局",
      taxRate: 10,
      netAmount: 1000,
      paymentMethod: "クレジットカード",
    },
    basis: overrides.basis ?? "past",
    previouslyExcluded: false,
    checks: overrides.checks ?? [],
  },
  warnings: overrides.warnings ?? [],
  link: overrides.link
    ? {
        recurringCostId: 1,
        month: "2026-12",
        taxRate: 10,
        basis: "past",
        isReady: true,
        needsMonthCheck: false,
        ...overrides.link,
      }
    : null,
  linkWarnings: [],
});

const rent: LinkableCost = {
  id: 1,
  name: "オフィス家賃",
  price: 150000,
  start_month: "2026-01-01",
  end_month: null,
  payment_cycle: "monthly",
  adjustments: [],
  linkedLines: [{ month: "2026-11", payee: "フドウサン 11" }],
};

const renderInbox = (rows: InboxRow[], recurringCosts: LinkableCost[] = []) =>
  renderWithMantine(
    <StatementInbox
      rows={rows}
      recurringCosts={recurringCosts}
      sources={[]}
      incomeCategoryList={["協賛金"]}
      expenseCategoryList={["通信費"]}
      paymentMethodList={["クレジットカード"]}
      teamList={["事務局"]}
      memberList={[{ value: "1", label: "経理太郎" }]}
    />,
  );

const checkbox = (payee: string) =>
  screen.getByRole("checkbox", { name: `${payee} を選択` });

describe("StatementInbox", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.approveStatementItems.mockResolvedValue({});
    mocks.setStatementItemsExcluded.mockResolvedValue({});
  });

  it("確認のみでよい明細だけを最初から選択し、それだけを承認する", async () => {
    renderInbox([
      row(1, "前回と同じ"),
      row(2, "重複あり", { warnings: ["定期費用と重複"] }),
      row(3, "初めて", { basis: "none", category: "" }),
      row(4, "確定済みの月", { itemDate: "2026-10-05" }),
      row(5, "月が不明", { checks: ["内容の月を確認してください"] }),
      row(6, "手入力の登録に似ている", { basis: "manual" }),
    ]);
    expect(checkbox("前回と同じ")).toBeChecked();
    expect(checkbox("重複あり")).not.toBeChecked();
    expect(checkbox("重複あり")).toBeEnabled();
    expect(checkbox("月が不明")).not.toBeChecked();
    expect(checkbox("手入力の登録に似ている")).not.toBeChecked();
    expect(checkbox("初めて")).toBeDisabled();
    expect(checkbox("確定済みの月")).toBeDisabled();

    fireEvent.click(
      screen.getByRole("button", { name: "選択した 1 件を承認" }),
    );
    await waitFor(() => expect(notifySuccess).toHaveBeenCalled());
    expect(mocks.approveStatementItems).toHaveBeenCalledWith({
      entries: [
        expect.objectContaining({
          item_id: 1,
          expense_amount: 1000,
          tax_rate: 10,
        }),
      ],
      links: [],
    });
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["profitLoss"],
    });
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("見出しのチェックで、承認できる明細をまとめて選択・解除する", async () => {
    renderInbox([
      row(1, "前回と同じ"),
      row(2, "重複あり", { warnings: ["定期費用と重複"] }),
      row(3, "初めて", { basis: "none", category: "" }),
      row(4, "月が不明", { checks: ["内容の月を確認してください"] }),
      row(5, "手入力の登録に似ている", { basis: "manual" }),
    ]);
    const selectAll = screen.getByRole("checkbox", {
      name: "このページの明細をすべて選択",
    });
    expect(selectAll).not.toBeChecked();

    fireEvent.click(selectAll);
    expect(selectAll).toBeChecked();
    expect(checkbox("重複あり")).toBeChecked();
    expect(checkbox("月が不明")).toBeChecked();
    expect(checkbox("初めて")).not.toBeChecked();

    fireEvent.click(
      screen.getByRole("button", { name: "選択した 4 件を承認" }),
    );
    await waitFor(() => expect(notifySuccess).toHaveBeenCalled());
    const message = vi.mocked(confirmAction).mock.calls[0][0];
    expect(message).toContain("重複の疑いがある明細が 1 件");
    expect(message).toContain("確認事項が表示されている明細が 1 件");
    expect(message).toContain("税率は要確認）が 1 件");
    expect(message).not.toContain("対象外");

    fireEvent.click(selectAll);
    expect(checkbox("前回と同じ")).not.toBeChecked();
    expect(
      screen.getByRole("button", { name: "選択した 0 件を承認" }),
    ).toBeDisabled();
  });

  it("まとめて解除した後に入力を直しても、選択された状態に戻らない", () => {
    renderInbox([row(1, "明細A"), row(2, "明細B")]);
    const description = screen.getAllByRole("textbox", { name: "内容" })[1];
    fireEvent.change(description, { target: { value: "" } });
    expect(checkbox("明細B")).toBeDisabled();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "このページの明細をすべて選択" }),
    );
    fireEvent.change(description, { target: { value: "直した内容" } });
    expect(checkbox("明細B")).toBeEnabled();
    expect(checkbox("明細B")).not.toBeChecked();
  });

  it("承認できる明細がないときは、まとめて選択できない", () => {
    renderInbox([row(1, "初めて", { basis: "none", category: "" })]);
    expect(
      screen.getByRole("checkbox", { name: "このページの明細をすべて選択" }),
    ).toBeDisabled();
  });

  it("画面で直した内容で登録する", async () => {
    renderInbox([row(1, "明細")]);
    fireEvent.change(screen.getByRole("textbox", { name: "内容" }), {
      target: { value: "直した内容" },
    });
    fireEvent.click(screen.getByRole("button", { name: /件を承認/ }));
    await waitFor(() =>
      expect(mocks.approveStatementItems).toHaveBeenCalledWith({
        entries: [expect.objectContaining({ description: "直した内容" })],
        links: [],
      }),
    );
  });

  it("収入の明細では、請求先を見て直せる", async () => {
    const income = row(1, "振込 ミホン");
    income.item.entryType = "income";
    income.suggestion.draft.billingTarget = "振込 ミホン";
    income.suggestion.draft.category = "協賛金";
    renderInbox([income]);
    fireEvent.change(screen.getByRole("textbox", { name: "請求先" }), {
      target: { value: "見本商事" },
    });
    fireEvent.click(screen.getByRole("button", { name: /件を承認/ }));
    await waitFor(() =>
      expect(mocks.approveStatementItems).toHaveBeenCalledWith({
        entries: [expect.objectContaining({ billing_target: "見本商事" })],
        links: [],
      }),
    );
  });

  it("登録に失敗したらエラーを出し、最新の内容を取り直す", async () => {
    mocks.approveStatementItems.mockResolvedValue({
      error: { kind: "validationFailed", message: "処理済みです" },
    });
    renderInbox([row(1, "明細")]);
    fireEvent.click(screen.getByRole("button", { name: /件を承認/ }));
    await waitFor(() =>
      expect(notifyError).toHaveBeenCalledWith("処理済みです"),
    );
    expect(notifySuccess).not.toHaveBeenCalled();
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("51 件目以降は次のページに分け、表示中のページだけを承認する", () => {
    renderInbox(
      Array.from({ length: 51 }, (_, index) => row(index + 1, `明細${index}`)),
    );
    expect(
      screen.getByRole("button", { name: "選択した 50 件を承認" }),
    ).toBeInTheDocument();
  });

  it("対象外にできる", async () => {
    renderInbox([row(7, "明細")]);
    fireEvent.click(screen.getByRole("button", { name: "対象外にする" }));
    await waitFor(() =>
      expect(mocks.setStatementItemsExcluded).toHaveBeenCalledWith([7], true),
    );
  });

  describe("定期費用の支払い", () => {
    it("前回と同じ定期費用で金額も一致する明細は、そのまま結び付けられる", async () => {
      renderInbox(
        [row(1, "フドウサン 12", { amount: 165000, link: {} }), row(2, "文具")],
        [rent],
      );
      expect(checkbox("フドウサン 12")).toBeChecked();
      fireEvent.click(
        screen.getByRole("button", { name: "選択した 2 件を承認" }),
      );
      await waitFor(() =>
        expect(mocks.approveStatementItems).toHaveBeenCalledWith({
          entries: [expect.objectContaining({ item_id: 2 })],
          links: [
            expect.objectContaining({
              item_id: 1,
              recurring_cost_id: 1,
              recurring_month: "2026-12-01",
              actual_amount: null,
            }),
          ],
        }),
      );
      const message = vi.mocked(confirmAction).mock.calls[0][0];
      expect(message).toContain("損益計算書に反映：1 件");
      expect(message).toContain("結び付け（損益計算書には追加しない）：1 件");
      expect(message).not.toContain("実績額");
    });

    it("金額が違うときは差額を示し、選んだときだけ実績額を合わせる", async () => {
      renderInbox(
        [
          row(1, "フドウサン 12", {
            amount: 170500,
            link: { isReady: false },
          }),
        ],
        [rent],
      );
      expect(checkbox("フドウサン 12")).not.toBeChecked();
      expect(screen.getByText(/差額/)).toHaveTextContent("5,000");
      fireEvent.click(checkbox("フドウサン 12"));
      fireEvent.click(
        screen.getByRole("checkbox", { name: /実績額を明細に合わせる/ }),
      );
      fireEvent.click(screen.getByRole("button", { name: /件を承認/ }));
      await waitFor(() =>
        expect(mocks.approveStatementItems).toHaveBeenCalledWith({
          entries: [],
          links: [expect.objectContaining({ actual_amount: 155000 })],
        }),
      );
    });

    it("確定済みの月は結び付けだけでき、実績額は変えられない", () => {
      renderInbox(
        [
          row(1, "フドウサン 10", {
            itemDate: "2026-10-31",
            amount: 170500,
            link: { month: "2026-10", isReady: false },
          }),
        ],
        [rent],
      );
      expect(checkbox("フドウサン 10")).toBeEnabled();
      expect(
        screen.getByRole("checkbox", { name: /実績額を明細に合わせる/ }),
      ).toBeDisabled();
    });

    it("同じ月に 2 件目は選べず、二重払いの可能性を示す", () => {
      renderInbox(
        [
          row(1, "フドウサン A", { amount: 165000, link: {} }),
          row(2, "フドウサン B", { amount: 165000, link: {} }),
          row(3, "フドウサン C", {
            amount: 165000,
            link: { month: "2026-11" },
          }),
        ],
        [rent],
      );
      expect(checkbox("フドウサン A")).toBeChecked();
      expect(checkbox("フドウサン B")).toBeDisabled();
      expect(checkbox("フドウサン C")).toBeDisabled();
      expect(screen.getAllByText(/二重払いの可能性/)).toHaveLength(2);
      // The month is free again once the first line is cleared.
      fireEvent.click(checkbox("フドウサン A"));
      expect(checkbox("フドウサン B")).toBeEnabled();
    });

    it("確かでない候補は、見出しのチェックではまとめて選択しない", () => {
      renderInbox(
        [
          row(1, "文具"),
          row(2, "別の店", {
            amount: 165000,
            link: { basis: "amount", isReady: false },
          }),
        ],
        [rent],
      );
      fireEvent.click(checkbox("文具"));
      const selectAll = screen.getByRole("checkbox", {
        name: "このページの明細をすべて選択",
      });
      fireEvent.click(selectAll);
      expect(checkbox("文具")).toBeChecked();
      expect(checkbox("別の店")).not.toBeChecked();
      fireEvent.click(checkbox("別の店"));
      expect(checkbox("別の店")).toBeChecked();
      expect(selectAll).toBeChecked();
    });

    it("返金や収入の明細では選べない", () => {
      const income = row(2, "入金");
      income.item.entryType = "income";
      renderInbox([row(1, "返金", { amount: -1100 }), income], [rent]);
      expect(
        screen.queryByRole("combobox", { name: "処理" }),
      ).not.toBeInTheDocument();
    });
  });
});
