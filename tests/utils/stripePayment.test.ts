import { describe, expect, it } from "vitest";
import {
  STRIPE_PAYMENT_TABS,
  resolveStripePaymentTab,
  DEFAULT_STRIPE_PAYMENT_FILTERS,
  filterStripePayments,
  itemNames,
  jstMonthRange,
  netAmount,
  NO_ITEM_NAME_LABEL,
  refundedAmount,
  resolveStripePaymentMonth,
  paymentItemName,
  stripeDashboardUrl,
  stripeItemNameOptions,
  summarizeStripePayments,
  summarizeStripePaymentsByItem,
  type StripePaymentListRow,
} from "@/app/utils/stripePayment";

let nextId = 1;
const payment = (
  overrides: Partial<StripePaymentListRow> = {},
): StripePaymentListRow => ({
  id: nextId++,
  source_type: "checkout_session",
  source_id: "cs_1",
  kind: "one_time",
  payment_intent_id: "pi_1",
  charge_id: "ch_1",
  subscription_id: null,
  customer_id: null,
  customer_name: "山田",
  amount: 5000,
  fee: 180,
  currency: "jpy",
  paid_at: "2026-12-01T01:00:00+00:00",
  livemode: false,
  inserted_at: "",
  updated_at: "",
  stripe_payment_items: [
    {
      id: 1,
      payment_id: 1,
      line_no: 0,
      product_id: "prod_1",
      price_id: "price_1",
      name: "プログラミング体験会支援",
      quantity: 1,
      amount: 5000,
    },
  ],
  stripe_refunds: [],
  stripe_disputes: [],
  ...overrides,
});

const refundRow = (amount: number, status = "succeeded") => ({
  id: `re_${amount}_${status}`,
  payment_id: 1,
  amount,
  status,
  reason: null,
  refunded_at: "",
  livemode: false,
  inserted_at: "",
  updated_at: "",
});

describe("jstMonthRange", () => {
  it("JST の月初 0 時から翌月初 0 時までを UTC で返す", () => {
    expect(jstMonthRange("2026-12")).toEqual({
      start: "2026-11-30T15:00:00.000Z",
      endExclusive: "2026-12-31T15:00:00.000Z",
    });
  });
});

describe("resolveStripePaymentMonth", () => {
  it("不正な月は JST の当月にする", () => {
    const now = new Date("2026-11-30T16:00:00Z"); // 2026-12-01 01:00 JST
    expect(resolveStripePaymentMonth("2026-13", now)).toBe("2026-12");
    expect(resolveStripePaymentMonth(undefined, now)).toBe("2026-12");
    expect(resolveStripePaymentMonth("2026-10", now)).toBe("2026-10");
  });
});

describe("refundedAmount / netAmount", () => {
  it("失敗・取り消しの返金は数えない", () => {
    const p = payment({
      stripe_refunds: [
        refundRow(1000),
        refundRow(300, "pending"),
        refundRow(500, "failed"),
        refundRow(200, "canceled"),
      ],
    });
    expect(refundedAmount(p)).toBe(1300);
    expect(netAmount(p)).toBe(5000 - 180 - 1300);
  });

  it("手数料が未確定（null）なら差引額では 0 として扱う", () => {
    expect(netAmount(payment({ fee: null }))).toBe(5000);
  });
});

describe("itemNames", () => {
  it("明細が無ければ「項目名なし」を返す", () => {
    expect(itemNames(payment({ stripe_payment_items: [] }))).toEqual([
      NO_ITEM_NAME_LABEL,
    ]);
  });
});

describe("filterStripePayments", () => {
  const list = [
    payment({ id: 1 }),
    payment({
      id: 2,
      kind: "subscription",
      stripe_payment_items: [
        {
          id: 2,
          payment_id: 2,
          line_no: 0,
          product_id: null,
          price_id: null,
          name: "月額会員",
          quantity: 1,
          amount: 3000,
        },
      ],
      stripe_refunds: [refundRow(3000)],
    }),
  ];

  it("選んだ項目名と完全一致する決済だけに絞り込む", () => {
    const itemName = paymentItemName(list[0]);
    expect(
      filterStripePayments(list, {
        ...DEFAULT_STRIPE_PAYMENT_FILTERS,
        itemName,
      }).map((p) => p.id),
    ).toEqual([list[0].id]);
    expect(
      filterStripePayments(list, {
        ...DEFAULT_STRIPE_PAYMENT_FILTERS,
        itemName: itemName.slice(0, 2),
      }),
    ).toEqual([]);
  });

  it("種別と返金ありで絞り込む", () => {
    expect(
      filterStripePayments(list, {
        ...DEFAULT_STRIPE_PAYMENT_FILTERS,
        kind: "subscription",
      }).map((p) => p.id),
    ).toEqual([2]);
    expect(
      filterStripePayments(list, {
        ...DEFAULT_STRIPE_PAYMENT_FILTERS,
        refundedOnly: true,
      }).map((p) => p.id),
    ).toEqual([2]);
  });
});

describe("summarizeStripePayments", () => {
  it("決済額・手数料・返金・差引と手数料未確定の件数を合計する", () => {
    expect(
      summarizeStripePayments([
        payment(),
        payment({ amount: 3000, fee: null, stripe_refunds: [refundRow(1000)] }),
      ]),
    ).toEqual({
      count: 2,
      amount: 8000,
      fee: 180,
      refunded: 1000,
      net: 8000 - 180 - 1000,
      unknownFeeCount: 1,
    });
  });
});

describe("stripeDashboardUrl", () => {
  it("テストモードは /test 配下の決済ページを開く", () => {
    expect(stripeDashboardUrl(payment())).toBe(
      "https://dashboard.stripe.com/test/payments/pi_1",
    );
  });
  it("PaymentIntent の無い請求書は請求書ページを開く", () => {
    expect(
      stripeDashboardUrl(
        payment({
          livemode: true,
          payment_intent_id: null,
          source_type: "invoice",
          source_id: "in_1",
        }),
      ),
    ).toBe("https://dashboard.stripe.com/invoices/in_1");
  });
});

const itemRow = (name: string, lineNo = 0) => ({
  id: lineNo + 1,
  payment_id: 1,
  line_no: lineNo,
  product_id: null,
  price_id: null,
  name,
  quantity: 1,
  amount: 1000,
});

describe("paymentItemName", () => {
  it("複数明細は明細順に「 / 」でつなぎ、明細が無ければ「項目名なし」にする", () => {
    expect(
      paymentItemName(
        payment({ stripe_payment_items: [itemRow("B", 1), itemRow("A", 0)] }),
      ),
    ).toBe("A / B");
    expect(paymentItemName(payment({ stripe_payment_items: [] }))).toBe(
      NO_ITEM_NAME_LABEL,
    );
  });
});

describe("stripeItemNameOptions", () => {
  it("重複を除いて並べる", () => {
    expect(
      stripeItemNameOptions([
        payment({ stripe_payment_items: [itemRow("B 会員")] }),
        payment({ stripe_payment_items: [itemRow("A 体験会")] }),
        payment({ stripe_payment_items: [itemRow("B 会員")] }),
      ]),
    ).toEqual(["A 体験会", "B 会員"]);
  });
});

describe("summarizeStripePaymentsByItem", () => {
  it("項目名ごとに合計し、決済額の大きい順に並べる（合計は全体の合計と一致する）", () => {
    const list = [
      payment({
        amount: 3000,
        fee: 100,
        stripe_payment_items: [itemRow("月額会員")],
      }),
      payment({
        amount: 5000,
        fee: null,
        stripe_payment_items: [itemRow("体験会")],
        stripe_refunds: [refundRow(1000)],
      }),
      payment({
        amount: 3000,
        fee: 100,
        stripe_payment_items: [itemRow("月額会員")],
      }),
    ];
    const result = summarizeStripePaymentsByItem(list);
    expect(result).toEqual([
      {
        itemName: "月額会員",
        count: 2,
        amount: 6000,
        fee: 200,
        refunded: 0,
        net: 5800,
        unknownFeeCount: 0,
      },
      {
        itemName: "体験会",
        count: 1,
        amount: 5000,
        fee: 0,
        refunded: 1000,
        net: 4000,
        unknownFeeCount: 1,
      },
    ]);
    const total = summarizeStripePayments(list);
    expect(result.reduce((sum, row) => sum + row.net, 0)).toBe(total.net);
  });

  it("決済が無ければ空配列を返す", () => {
    expect(summarizeStripePaymentsByItem([])).toEqual([]);
  });
});

describe("STRIPE_PAYMENT_TABS / resolveStripePaymentTab（振り分けを停止中）", () => {
  it("決済一覧タブだけを出し、振り分けのタブの指定は決済一覧として扱う", () => {
    expect(STRIPE_PAYMENT_TABS.map((tab) => tab.value)).toEqual(["list"]);
    expect(resolveStripePaymentTab("unassigned")).toBe("list");
    expect(resolveStripePaymentTab("assignments")).toBe("list");
    expect(resolveStripePaymentTab(undefined)).toBe("list");
  });
});
