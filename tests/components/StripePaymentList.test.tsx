// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import StripePaymentList from "@/app/components/stripePayments/StripePaymentList";
import type { StripePaymentListRow } from "@/app/utils/stripePayment";
import { renderWithMantine } from "../testUtils/renderWithMantine";

const mockPush = vi.fn();
const mockInvalidateQueries = vi.fn();
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));
let mockSearch = "";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: vi.fn() }),
  usePathname: () => "/stripe-payments",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
const saveStripePaymentAssignment = vi.fn();
vi.mock("@/app/utils/supabase/stripeAssignments", () => ({
  saveStripePaymentAssignment: (...args: unknown[]) =>
    saveStripePaymentAssignment(...args),
}));
vi.mock("@/app/utils/notify", () =>
  import("@/tests/testUtils/mockNotify").then((m) => m.mockNotify()),
);

const routing = { mappings: [], assignments: [] };

const item = (paymentId: number, name: string, amount: number) => ({
  id: paymentId,
  payment_id: paymentId,
  line_no: 0,
  product_id: null,
  price_id: null,
  name,
  quantity: 1,
  amount,
});

const base = {
  source_type: "checkout_session",
  payment_intent_id: "pi_1",
  charge_id: "ch_1",
  subscription_id: null,
  customer_id: null,
  tax: null,
  currency: "jpy",
  livemode: true,
  inserted_at: "",
  updated_at: "",
  stripe_disputes: [],
};

const payments: StripePaymentListRow[] = [
  {
    ...base,
    id: 1,
    source_id: "cs_1",
    kind: "one_time",
    customer_name: "山田 花子",
    amount: 5000,
    fee: 180,
    paid_at: "2026-12-01T01:00:00+00:00",
    stripe_payment_items: [item(1, "プログラミング体験会支援", 5000)],
    stripe_refunds: [],
  },
  {
    ...base,
    id: 2,
    source_type: "invoice",
    source_id: "in_1",
    kind: "subscription",
    customer_name: "鈴木 一郎",
    amount: 3000,
    fee: null,
    paid_at: "2026-12-02T01:00:00+00:00",
    stripe_payment_items: [item(2, "月額会員", 3000)],
    stripe_refunds: [
      {
        id: "re_1",
        payment_id: 2,
        amount: 3000,
        status: "succeeded",
        reason: null,
        refunded_at: "",
        livemode: true,
        inserted_at: "",
        updated_at: "",
      },
    ],
  },
];

const rows = () => screen.getAllByRole("row").slice(1);

describe("StripePaymentList", () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockSearch = "";
    window.history.replaceState(null, "", "/stripe-payments");
  });

  it("決済の一覧と月の合計を表示する", () => {
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={routing}
      />,
    );
    expect(rows()).toHaveLength(2);
    expect(
      within(rows()[0]).getByText("プログラミング体験会支援"),
    ).toBeInTheDocument();
    expect(screen.getByText("全額返金")).toBeInTheDocument();
    expect(screen.getByText("この月の合計（2 件）")).toBeInTheDocument();
    // Summary net 8000 - 180 - 3000 equals row 1 net 5000 - 180.
    expect(screen.getAllByText("￥4,820")).toHaveLength(2);
    expect(screen.getByText("手数料未確定 1 件を含まない")).toBeInTheDocument();
  });

  it("項目名を一覧から選ぶと明細と合計が絞り込まれ、URL に残る", async () => {
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={routing}
      />,
    );
    fireEvent.click(screen.getByRole("textbox", { name: "項目名" }));
    fireEvent.click(await screen.findByRole("option", { name: "月額会員" }));
    expect(rows()).toHaveLength(1);
    expect(within(rows()[0]).getByText("鈴木 一郎")).toBeInTheDocument();
    expect(screen.getByText("絞り込み結果の合計（1 件）")).toBeInTheDocument();
    expect(window.location.search).toBe(
      `?item=${encodeURIComponent("月額会員")}`,
    );
  });

  it("URL の項目名で絞り込んだ状態で開き、月を変えても項目名を引き継ぐ", () => {
    mockSearch = `item=${encodeURIComponent("プログラミング体験会支援")}`;
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={routing}
      />,
    );
    expect(rows()).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "項目名" })).toHaveValue(
      "プログラミング体験会支援",
    );
    fireEvent.click(screen.getByRole("button", { name: "前月" }));
    expect(mockPush).toHaveBeenCalledWith(
      `/stripe-payments?month=2026-11&item=${encodeURIComponent("プログラミング体験会支援")}`,
    );
  });

  it("URL の項目名がその月に無くても選択肢に残し、該当なしを表示する", () => {
    mockSearch = `item=${encodeURIComponent("先月だけの項目")}`;
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={routing}
      />,
    );
    expect(screen.getByRole("textbox", { name: "項目名" })).toHaveValue(
      "先月だけの項目",
    );
    expect(
      screen.getByText("条件に合う決済はありません。"),
    ).toBeInTheDocument();
    expect(screen.getByText("絞り込み結果の合計（0 件）")).toBeInTheDocument();
  });

  it("項目名の選択を解除すると URL から項目名を消し、全件に戻す", () => {
    mockSearch = `month=2026-12&item=${encodeURIComponent("月額会員")}`;
    window.history.replaceState(null, "", `/stripe-payments?${mockSearch}`);
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={routing}
      />,
    );
    expect(rows()).toHaveLength(1);
    fireEvent.click(screen.getByLabelText("項目名の選択を解除"));
    expect(rows()).toHaveLength(2);
    expect(window.location.search).toBe("?month=2026-12");
  });

  it("項目名別の集計は種別の絞り込みを反映し、項目名の絞り込みは反映せず選択中を示す", () => {
    mockSearch = `item=${encodeURIComponent("月額会員")}`;
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={routing}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: "項目名別の集計" }));
    expect(rows()).toHaveLength(2);
    // Totals match the per-item table, not the selected item alone.
    expect(screen.getByText("この月の合計（2 件）")).toBeInTheDocument();
    expect(window.location.search).toBe(
      `?item=${encodeURIComponent("月額会員")}&view=items`,
    );
    fireEvent.click(screen.getByRole("button", { name: "前月" }));
    expect(mockPush).toHaveBeenCalledWith(
      `/stripe-payments?month=2026-11&item=${encodeURIComponent("月額会員")}&view=items`,
    );
    expect(screen.getByRole("button", { name: "月額会員" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(
      screen.getByRole("button", { name: "プログラミング体験会支援" }),
    ).not.toHaveAttribute("aria-current");
    fireEvent.click(screen.getByRole("radio", { name: "単発" }));
    expect(rows()).toHaveLength(1);
    expect(
      within(rows()[0]).getByText("プログラミング体験会支援"),
    ).toBeInTheDocument();
  });

  it("項目名別の集計を表示し、項目名を選ぶとその項目の明細に切り替える", () => {
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={routing}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: "項目名別の集計" }));
    const summaryRows = rows();
    expect(summaryRows).toHaveLength(2);
    // Larger amount first.
    expect(
      within(summaryRows[0]).getByText("プログラミング体験会支援"),
    ).toBeInTheDocument();
    expect(
      within(summaryRows[1]).getByText("（未確定 1 件）"),
    ).toBeInTheDocument();
    fireEvent.click(
      within(summaryRows[1]).getByRole("button", { name: "月額会員" }),
    );
    expect(rows()).toHaveLength(1);
    expect(within(rows()[0]).getByText("鈴木 一郎")).toBeInTheDocument();
    expect(window.location.search).toBe(
      `?item=${encodeURIComponent("月額会員")}`,
    );
    expect(screen.getByRole("region", { name: "決済一覧" })).toHaveFocus();
  });

  it("同じ月のまま URL が変わったら（戻る・進む）項目名と表示を追従する", () => {
    // A fresh element each time: React skips re-rendering an identical element.
    const ui = () => (
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={routing}
      />
    );
    const { rerender } = renderWithMantine(ui());
    expect(rows()).toHaveLength(2);

    mockSearch = `item=${encodeURIComponent("月額会員")}&view=items`;
    rerender(ui());
    expect(screen.getByRole("button", { name: "月額会員" })).toHaveAttribute(
      "aria-current",
      "true",
    );

    mockSearch = `item=${encodeURIComponent("月額会員")}`;
    rerender(ui());
    expect(rows()).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "項目名" })).toHaveValue(
      "月額会員",
    );
  });

  it("URL の view=items なら項目名別の集計で開く", () => {
    mockSearch = "view=items";
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={routing}
      />,
    );
    expect(
      screen.getByRole("button", { name: "プログラミング体験会支援" }),
    ).toBeInTheDocument();
  });

  it("消費税（Stripe の税額が無ければ税込 10%）を列と合計に出す", () => {
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={[{ ...payments[0], tax: 370 }, payments[1]]}
      />,
    );
    // 370 (Stripe) + 3000 / 11 = 272.
    expect(within(rows()[0]).getByText("￥370")).toBeInTheDocument();
    expect(within(rows()[0]).getByText("（Stripe）")).toBeInTheDocument();
    expect(within(rows()[1]).getByText("￥272")).toBeInTheDocument();
    expect(screen.getByText("￥642")).toBeInTheDocument();
  });

  it("CSV 出力で表示中（絞り込み後）の決済をダウンロードする", () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => "blob:csv");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    renderWithMantine(
      <StripePaymentList month="2026-12" payments={payments} />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "決済の明細を CSV で出力" }),
    );
    expect(click).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:csv");
    click.mockRestore();
    vi.useRealTimers();
  });

  it("決済が無い月はその旨を表示する", () => {
    renderWithMantine(
      <StripePaymentList month="2026-11" payments={[]} routing={routing} />,
    );
    expect(screen.getByText("この月の決済はありません。")).toBeInTheDocument();
  });

  it("Stripe ダッシュボードへのリンクを新しいタブで開く", () => {
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={routing}
      />,
    );
    const links = screen.getAllByRole("link", { name: "開く" });
    expect(links[0]).toHaveAttribute(
      "href",
      "https://dashboard.stripe.com/payments/pi_1",
    );
    expect(links[0]).toHaveAttribute("target", "_blank");
  });
  it("案件付きの割り当ては案件名を出さず、個別に割り当て直すと案件なしで保存する", async () => {
    saveStripePaymentAssignment.mockClear().mockResolvedValue({});
    renderWithMantine(
      <StripePaymentList
        month="2026-12"
        payments={payments}
        routing={{
          mappings: [],
          assignments: [
            {
              payment_id: 1,
              team: "広報",
              matter_id: 5,
              matters: { title: "体験会案件", team: "広報" },
              stripe_payments: null,
            },
          ],
        }}
      />,
    );
    const row = rows().find((r) => within(r).queryByText("山田 花子"));
    expect(row).toBeDefined();
    expect(within(row!).getByText(/広報/)).toBeInTheDocument();
    expect(screen.queryByText(/体験会案件/)).toBeNull();

    fireEvent.click(
      within(row!).getByRole("button", { name: "個別に割り当て" }),
    );
    expect(await screen.findByRole("textbox", { name: "チーム" })).toHaveValue(
      "広報",
    );
    expect(screen.queryByRole("textbox", { name: /案件/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(saveStripePaymentAssignment).toHaveBeenCalledWith({
        paymentId: 1,
        team: "広報",
        matterId: null,
      }),
    );
  });
  it("振り分けの情報を渡さないときは振り分け先の列と個別の割り当てを出さない", () => {
    renderWithMantine(
      <StripePaymentList month="2026-12" payments={payments} />,
    );
    expect(rows()).toHaveLength(2);
    expect(
      screen.queryByRole("columnheader", { name: "振り分け先" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "個別に割り当て" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("未振り分け")).not.toBeInTheDocument();
  });
});
