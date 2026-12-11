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
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: vi.fn() }),
  usePathname: () => "/stripe-payments",
  useSearchParams: () => new URLSearchParams("tab=payouts"),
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
      payment_intent_id: "pi_1",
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
      payment_intent_id: null,
      description: "残高の調整",
      transacted_at: "2026-12-02T01:00:00+00:00",
    },
  ],
};

const linkedPayments: StripePayoutLinkedPayment[] = [
  {
    id: 1,
    charge_id: "ch_1",
    payment_intent_id: "pi_1",
    customer_name: "山田 花子",
    stripe_payment_items: [{ line_no: 0, name: "プログラミング体験会支援" }],
  },
];

describe("StripePayoutList", () => {
  beforeEach(() => {
    mockPush.mockClear();
  });

  it("入金ごとに手数料・調整の内訳と取引の明細を表示する", () => {
    renderWithMantine(
      <StripePayoutList
        month="2027-01"
        payouts={[payout]}
        linkedPayments={linkedPayments}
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
    // Month total and the payout card both show the fee and the net.
    expect(screen.getAllByText("-￥180").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("￥4,720").length).toBeGreaterThanOrEqual(2);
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
          },
          { ...payout, amount: 1 },
        ]}
        linkedPayments={linkedPayments}
      />,
    );
    expect(
      screen.getByText(/Stripe が入金の照合を終えると内訳が表示されます/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/内訳の合計が入金額と一致しません/),
    ).toBeInTheDocument();
  });

  it("入金の無い月はその旨を表示し、月を変えると入金タブのまま移動する", () => {
    renderWithMantine(
      <StripePayoutList month="2027-01" payouts={[]} linkedPayments={[]} />,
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
});
