import { describe, expect, it } from "vitest";
import {
  buildPayoutPaymentIndex,
  formatPayoutDate,
  isDepositedPayout,
  linkedPaymentOf,
  payoutTransactionItemName,
  payoutBreakdown,
  payoutCategory,
  payoutDetailState,
  payoutTransactionLabel,
  STRIPE_PAYOUT_CSV_HEADER,
  stripePayoutsCsv,
  sumBreakdowns,
  type StripePayoutLinkedPayment,
  type StripePayoutListRow,
  type StripePayoutTransactionRow,
} from "@/app/utils/stripePayout";

const tx = (
  overrides: Partial<StripePayoutTransactionRow> = {},
): StripePayoutTransactionRow => ({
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
  ...overrides,
});

const transactions = [
  tx(),
  tx({
    id: "txn_re",
    type: "refund",
    reporting_category: "refund",
    amount: -400,
    fee: 0,
    net: -400,
    source_id: "re_1",
  }),
  tx({
    id: "txn_adj",
    type: "adjustment",
    reporting_category: "other_adjustment",
    amount: -100,
    fee: 0,
    net: -100,
    source_id: "adj_1",
    charge_id: null,
    description: "調整",
  }),
  tx({
    id: "txn_fee",
    type: "stripe_fee",
    reporting_category: "fee",
    amount: -50,
    fee: 0,
    net: -50,
    source_id: null,
    charge_id: null,
    description: "Radar",
  }),
];

const payoutRow = (
  overrides: Partial<StripePayoutListRow> = {},
): StripePayoutListRow => ({
  id: "po_1",
  amount: 4270,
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
  transactions,
  ...overrides,
});

const linked: StripePayoutLinkedPayment = {
  id: 1,
  charge_id: "ch_1",
  customer_name: "山田",
  stripe_payment_items: [{ line_no: 0, name: "体験会" }],
};

describe("payoutCategory / payoutTransactionLabel", () => {
  it("Stripe の reporting_category で区分し、未知の区分は調整として扱う", () => {
    expect(payoutCategory({ reporting_category: "charge" })).toBe("charge");
    expect(payoutCategory({ reporting_category: "refund_failure" })).toBe(
      "refund",
    );
    expect(payoutCategory({ reporting_category: "dispute_reversal" })).toBe(
      "dispute",
    );
    expect(payoutCategory({ reporting_category: "fee" })).toBe("fee");
    expect(payoutCategory({ reporting_category: "payout_reversal" })).toBe(
      "adjustment",
    );
    expect(payoutCategory({ reporting_category: "anything_new" })).toBe(
      "adjustment",
    );
  });

  it("未知の区分は type 付きで「その他」と表示する", () => {
    expect(
      payoutTransactionLabel({
        reporting_category: "other_adjustment",
        type: "adjustment",
      }),
    ).toBe("調整");
    expect(
      payoutTransactionLabel({ reporting_category: "x", type: "climate" }),
    ).toBe("その他（climate）");
  });
});

describe("payoutBreakdown", () => {
  it("区分ごとに合計し、手数料は決済ごとの手数料と手数料の取引の合計（入金額は差引額の合計と一致）", () => {
    const breakdown = payoutBreakdown(transactions);
    expect(breakdown).toEqual({
      charges: 5000,
      refunds: -400,
      disputes: 0,
      adjustments: -100,
      fees: 230,
      net: 4270,
      count: 4,
    });
    expect(
      breakdown.charges +
        breakdown.refunds +
        breakdown.disputes +
        breakdown.adjustments -
        breakdown.fees,
    ).toBe(breakdown.net);
  });

  it("複数の入金の内訳を合計する", () => {
    const one = payoutBreakdown(transactions);
    expect(sumBreakdowns([one, one]).net).toBe(8540);
    expect(sumBreakdowns([]).count).toBe(0);
  });
});

describe("payoutDetailState", () => {
  it("内訳の合計が入金額と一致すれば complete、異なれば mismatch", () => {
    expect(payoutDetailState(payoutRow())).toBe("complete");
    expect(payoutDetailState(payoutRow({ amount: 9999 }))).toBe("mismatch");
  });

  it("手動の入金は manual、照合前で内訳が未取得なら pending", () => {
    expect(payoutDetailState(payoutRow({ automatic: false }))).toBe("manual");
    expect(
      payoutDetailState(
        payoutRow({
          transactions_synced_at: null,
          transactions: [],
          reconciliation_status: "in_progress",
        }),
      ),
    ).toBe("pending");
  });

  it("照合済みなのに内訳が未取得なら unsynced（照合待ちとは表示しない）", () => {
    expect(
      payoutDetailState(
        payoutRow({ transactions_synced_at: null, transactions: [] }),
      ),
    ).toBe("unsynced");
  });

  it("失敗・取り消し・照合対象外で内訳が未取得なら unavailable（照合待ちとは表示しない）", () => {
    const unsynced = { transactions_synced_at: null, transactions: [] };
    expect(
      payoutDetailState(payoutRow({ ...unsynced, status: "failed" })),
    ).toBe("unavailable");
    expect(
      payoutDetailState(payoutRow({ ...unsynced, status: "canceled" })),
    ).toBe("unavailable");
    expect(
      payoutDetailState(
        payoutRow({ ...unsynced, reconciliation_status: "not_applicable" }),
      ),
    ).toBe("unavailable");
  });
});

describe("linkedPaymentOf", () => {
  it("決済は Charge、返金・チャージバックは返金・チャージバックの ID から決済を引く", () => {
    const index = buildPayoutPaymentIndex(
      [linked],
      [
        { id: "re_1", payment_id: 1 },
        { id: "du_1", payment_id: 1 },
        { id: "re_unknown", payment_id: 99 },
      ],
    );
    expect(linkedPaymentOf(tx(), index)).toBe(linked);
    expect(
      linkedPaymentOf(tx({ charge_id: null, source_id: "re_1" }), index),
    ).toBe(linked);
    expect(
      linkedPaymentOf(tx({ charge_id: null, source_id: "du_1" }), index),
    ).toBe(linked);
    expect(
      linkedPaymentOf(tx({ charge_id: null, source_id: "re_unknown" }), index),
    ).toBeNull();
    expect(
      linkedPaymentOf(
        tx({ charge_id: "ch_other", source_id: "ch_other" }),
        index,
      ),
    ).toBeNull();
  });
});

describe("payoutTransactionItemName", () => {
  it("決済の項目名、無ければ Stripe の説明を返す", () => {
    expect(payoutTransactionItemName({ description: "説明" }, linked)).toBe(
      "体験会",
    );
    const unnamed = { ...linked, stripe_payment_items: [] };
    expect(payoutTransactionItemName({ description: "説明" }, unnamed)).toBe(
      "説明",
    );
    expect(payoutTransactionItemName({ description: null }, unnamed)).toBe(
      "（項目名なし）",
    );
    expect(payoutTransactionItemName({ description: null }, null)).toBeNull();
  });
});

describe("isDepositedPayout", () => {
  it("失敗・取り消しの入金は口座に入金されていないものとして扱う", () => {
    expect(isDepositedPayout({ status: "paid" })).toBe(true);
    expect(isDepositedPayout({ status: "in_transit" })).toBe(true);
    expect(isDepositedPayout({ status: "failed" })).toBe(false);
    expect(isDepositedPayout({ status: "canceled" })).toBe(false);
  });
});

describe("formatPayoutDate", () => {
  it("JST の日付で表示する", () => {
    expect(formatPayoutDate("2026-12-31T15:00:00+00:00")).toBe("2027/01/01");
  });
});

describe("stripePayoutsCsv", () => {
  it("取引ごとに 1 行、内訳の無い入金も 1 行出力する", () => {
    const csv = stripePayoutsCsv(
      [
        payoutRow(),
        payoutRow({
          id: "po_2",
          amount: 1000,
          status: "in_transit",
          transactions: [],
          transactions_synced_at: null,
        }),
      ],
      buildPayoutPaymentIndex([linked]),
    );
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe(STRIPE_PAYOUT_CSV_HEADER.join(","));
    expect(lines[1]).toBe(
      "2027/01/01,po_1,4270,入金済み,2026/12/01 10:00,決済,山田,体験会,,5000,180,4820,txn_1",
    );
    expect(lines[3]).toBe(
      "2027/01/01,po_1,4270,入金済み,2026/12/01 10:00,調整,,,調整,-100,0,-100,txn_adj",
    );
    expect(lines[5]).toBe("2027/01/01,po_2,1000,振込中,,,,,,,,,");
    expect(lines).toHaveLength(7);
  });
});
