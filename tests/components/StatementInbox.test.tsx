// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import StatementInbox from "@/app/components/statementImports/StatementInbox";
import { confirmAction } from "@/app/utils/confirmAction";
import { notifyError, notifySuccess } from "@/app/utils/notify";
import type { InboxRow } from "@/app/utils/supabase/statementImportData";
import { renderWithMantine } from "../testUtils/renderWithMantine";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  invalidateQueries: vi.fn(),
  registerStatementItems: vi.fn(),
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
  registerStatementItems: mocks.registerStatementItems,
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
    amount: 1100,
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
});

const renderInbox = (rows: InboxRow[]) =>
  renderWithMantine(
    <StatementInbox
      rows={rows}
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
    mocks.registerStatementItems.mockResolvedValue({});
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
    expect(mocks.registerStatementItems).toHaveBeenCalledWith([
      expect.objectContaining({
        item_id: 1,
        expense_amount: 1000,
        tax_rate: 10,
      }),
    ]);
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
      expect(mocks.registerStatementItems).toHaveBeenCalledWith([
        expect.objectContaining({ description: "直した内容" }),
      ]),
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
      expect(mocks.registerStatementItems).toHaveBeenCalledWith([
        expect.objectContaining({ billing_target: "見本商事" }),
      ]),
    );
  });

  it("登録に失敗したらエラーを出し、最新の内容を取り直す", async () => {
    mocks.registerStatementItems.mockResolvedValue({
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
});
