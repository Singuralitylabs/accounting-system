// @vitest-environment jsdom
import { fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import StripePayoutList from "@/app/components/stripePayments/StripePayoutList";
import type {
  StripePayoutLinkedPayment,
  StripePayoutListRow,
} from "@/app/utils/stripePayout";
import { renderWithMantine } from "../testUtils/renderWithMantine";

const mockPush = vi.fn();
let mockSearch = "tab=payouts";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: vi.fn() }),
  usePathname: () => "/stripe-payments",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

const payout: StripePayoutListRow = {
  id: "po_1",
  amount: 4720,
  currency: "jpy",
  status: "paid",
  automatic: true,
  reconciliation_status: "completed",
  arrival_at: "2027-01-01T00:00:00+00:00",
  stripe_created_at: "2026-12-31T00:00:00+00:00",
  failure_message: null,
  livemode: true,
  transactions_synced_at: "2027-01-01T00:00:00+00:00",
  inserted_at: "",
  updated_at: "",
  transactions: [
    {
      id: "txn_1",
      payout_id: "po_1",
      type: "charge",
      reporting_category: "charge",
      amount: 5000,
      fee: 180,
      net: 4820,
      source_id: "ch_1",
      charge_id: "ch_1",
      description: null,
      transacted_at: "2026-12-01T01:00:00+00:00",
    },
    {
      id: "txn_adj",
      payout_id: "po_1",
      type: "adjustment",
      reporting_category: "other_adjustment",
      amount: -100,
      fee: 0,
      net: -100,
      source_id: "adj_1",
      charge_id: null,
      description: "残高の調整",
      transacted_at: "2026-12-02T01:00:00+00:00",
    },
  ],
};

const linkedPayments: StripePayoutLinkedPayment[] = [
  {
    id: 1,
    charge_id: "ch_1",
    customer_name: "山田 花子",
    stripe_payment_items: [{ line_no: 0, name: "プログラミング体験会支援" }],
  },
];

describe("StripePayoutList", () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockSearch = "tab=payouts";
  });

  it("入金ごとに手数料・調整の内訳と取引の明細を表示する", () => {
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[payout]}
        linkedPayments={linkedPayments}
        sourceLinks={[]}
      />,
    );
    expect(screen.getByText("入金日 2027/01/01")).toBeInTheDocument();
    expect(screen.getByText("入金済み")).toBeInTheDocument();
    const table = screen.getByRole("table", {
      name: "2027/01/01 の入金の内訳",
    });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(within(rows[0]).getByText("山田 花子")).toBeInTheDocument();
    expect(
      within(rows[0]).getByText("プログラミング体験会支援"),
    ).toBeInTheDocument();
    expect(within(rows[1]).getByText("調整")).toBeInTheDocument();
    expect(within(rows[1]).getByText("残高の調整")).toBeInTheDocument();
    // A single deposit: no month total, only the payout's own breakdown.
    expect(screen.queryByText(/この月の合計/)).not.toBeInTheDocument();
    expect(screen.getAllByText("￥4,720")).toHaveLength(1);
    expect(
      screen.queryByText(/内訳の合計が入金額と一致しません/),
    ).not.toBeInTheDocument();
  });

  it("照合前の入金はその旨を表示し、内訳の合計が合わなければ警告する", () => {
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[
          {
            ...payout,
            id: "po_pending",
            transactions: [],
            transactions_synced_at: null,
            status: "in_transit",
            reconciliation_status: "in_progress",
          },
          { ...payout, amount: 1 },
        ]}
        linkedPayments={linkedPayments}
        sourceLinks={[]}
      />,
    );
    expect(
      screen.getByText(/Stripe が入金の照合を終えると内訳が表示されます/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/内訳の合計が入金額と一致しません/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/内訳を取得できていない入金 1 件は/),
    ).toBeInTheDocument();
  });

  it("入金 1 件と失敗 1 件の月は月の合計を表示せず、失敗した入金は内訳が作られない旨を表示する", () => {
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[
          payout,
          {
            ...payout,
            id: "po_failed",
            amount: 9000,
            status: "failed",
            failure_message: "口座が見つかりません",
            transactions: [],
            transactions_synced_at: null,
          },
        ]}
        linkedPayments={linkedPayments}
        sourceLinks={[]}
      />,
    );
    // Only one payout counts toward the month, so the month total is not shown.
    expect(screen.queryByText(/この月の合計/)).not.toBeInTheDocument();
    expect(
      screen.getByText("失敗の理由: 口座が見つかりません"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Stripe がこの入金の内訳を作成しないため/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Stripe が入金の照合を終えると/),
    ).not.toBeInTheDocument();
  });

  it("失敗した入金だけの月は月の合計を表示せず、入金ごとの表示は残す", () => {
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[
          {
            ...payout,
            id: "po_failed",
            amount: 9000,
            status: "failed",
            failure_message: "口座が見つかりません",
            transactions: [],
            transactions_synced_at: null,
          },
        ]}
        linkedPayments={[]}
        sourceLinks={[]}
      />,
    );
    expect(screen.queryByText(/この月の合計/)).not.toBeInTheDocument();
    expect(
      screen.getByText("失敗の理由: 口座が見つかりません"),
    ).toBeInTheDocument();
    expect(screen.getByText(/口座に入金されていません/)).toBeInTheDocument();
  });

  it("入金が 2 件以上の月は月の合計を表示し、失敗・取り消しの入金は件数・合計に含めない", () => {
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[
          payout,
          { ...payout, id: "po_2" },
          {
            ...payout,
            id: "po_failed",
            amount: 9000,
            status: "failed",
            transactions: [],
            transactions_synced_at: null,
          },
        ]}
        linkedPayments={linkedPayments}
        sourceLinks={[]}
      />,
    );
    expect(
      screen.getByText(
        "この月の合計（入金 2 件、入金額 ￥9,440。失敗・取り消しの入金を除く）",
      ),
    ).toBeInTheDocument();
    expect(screen.getAllByText("￥9,440")).toHaveLength(1);
    expect(screen.getAllByText("-￥360")).toHaveLength(1);
  });

  it("照合済みで内訳が未取得の入金は取り込みの依頼を案内する", () => {
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[
          { ...payout, transactions: [], transactions_synced_at: null },
        ]}
        linkedPayments={[]}
        sourceLinks={[]}
      />,
    );
    expect(
      screen.getByText(/開発者に取り込み（バックフィル）を依頼してください/),
    ).toBeInTheDocument();
  });

  it("手数料が 0 円の月は「-￥0」ではなく「￥0」と表示する", () => {
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[
          {
            ...payout,
            status: "in_transit",
            transactions: [],
            transactions_synced_at: null,
          },
          {
            ...payout,
            id: "po_2",
            status: "in_transit",
            transactions: [],
            transactions_synced_at: null,
          },
        ]}
        linkedPayments={[]}
        sourceLinks={[]}
      />,
    );
    expect(screen.queryByText("-￥0")).not.toBeInTheDocument();
    expect(screen.getAllByText("￥0").length).toBeGreaterThan(0);
  });

  it("返金の取引は返金を通じて元の決済の顧客名・項目名を表示する", () => {
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[
          {
            ...payout,
            amount: -400,
            transactions: [
              {
                ...payout.transactions[0],
                id: "txn_re",
                type: "refund",
                reporting_category: "refund",
                amount: -400,
                fee: 0,
                net: -400,
                source_id: "re_1",
                charge_id: null,
              },
            ],
          },
        ]}
        linkedPayments={linkedPayments}
        sourceLinks={[{ id: "re_1", payment_id: 1 }]}
      />,
    );
    const table = screen.getByRole("table", {
      name: "2027/01/01 の入金の内訳",
    });
    const row = within(table).getAllByRole("row")[1];
    expect(within(row).getByText("返金")).toBeInTheDocument();
    expect(within(row).getByText("山田 花子")).toBeInTheDocument();
    expect(
      within(row).getByText("プログラミング体験会支援"),
    ).toBeInTheDocument();
  });

  it("入金の無い月はその旨を表示し、月を変えると入金タブのまま移動する", () => {
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[]}
        linkedPayments={[]}
        sourceLinks={[]}
      />,
    );
    expect(screen.getByText("この月の入金はありません。")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "入金の内訳を CSV で出力" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "前月" }));
    expect(mockPush).toHaveBeenCalledWith(
      "/stripe-payments?tab=payouts&month=2026-12",
    );
  });

  it("月を変えても決済一覧の項目名・表示の指定を引き継ぐ", () => {
    mockSearch = "tab=payouts&month=2027-01&item=A&view=items";
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[]}
        linkedPayments={[]}
        sourceLinks={[]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "前月" }));
    expect(mockPush).toHaveBeenCalledWith(
      "/stripe-payments?tab=payouts&month=2026-12&item=A&view=items",
    );
  });
});
