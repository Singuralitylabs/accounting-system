import { describe, expect, it } from "vitest";
import {
  checkoutSessionToRecord,
  chargeFee,
  disputeToRow,
  invoiceToRecord,
  isSkip,
  paymentIntentToRecord,
  refundToRow,
  StripeUnsupportedPaymentError,
  checkoutSessionTax,
  invoiceTax,
} from "@/app/utils/stripe/stripePaymentMapping";
import {
  charge,
  checkoutLineItem,
  checkoutSession,
  dispute,
  invoice,
  invoiceLine,
  paymentIntent,
  refund,
} from "./stripeTestFixtures";

describe("checkoutSessionToRecord", () => {
  it("単発決済を決済と明細に変換する（決済日時は Charge の作成日時）", () => {
    const record = checkoutSessionToRecord(
      checkoutSession(),
      [checkoutLineItem()],
      charge(),
    );
    expect(isSkip(record)).toBe(false);
    if (isSkip(record)) return;
    expect(record.payment).toEqual({
      source_type: "checkout_session",
      source_id: "cs_1",
      kind: "one_time",
      payment_intent_id: "pi_1",
      charge_id: "ch_1",
      subscription_id: null,
      customer_id: null,
      customer_name: "山田 花子",
      amount: 5000,
      fee: 180,
      tax: null,
      currency: "jpy",
      paid_at: "2026-12-01T01:00:00.000Z",
      livemode: false,
    });
    expect(record.items).toEqual([
      {
        product_id: "prod_1",
        price_id: "price_1",
        name: "プログラミング体験会支援",
        quantity: 1,
        amount: 5000,
      },
    ]);
  });

  it("明細の説明が空なら商品名を項目名にする", () => {
    const record = checkoutSessionToRecord(
      checkoutSession(),
      [checkoutLineItem({ description: null })],
      charge(),
    );
    if (isSkip(record)) throw new Error("skip");
    expect(record.items[0].name).toBe("商品名");
  });

  it("顧客のメールアドレスは保存しない", () => {
    const record = checkoutSessionToRecord(checkoutSession(), [], charge());
    expect(JSON.stringify(record)).not.toContain("x@example.com");
  });

  it("Charge がまだ無い場合は手数料を null（未確定）にする", () => {
    const record = checkoutSessionToRecord(checkoutSession(), [], null);
    if (isSkip(record)) throw new Error("skip");
    expect(record.payment.fee).toBeNull();
    expect(record.payment.charge_id).toBeNull();
  });

  it("サブスクの Checkout は対象外（invoice.paid で取り込む）", () => {
    expect(
      isSkip(
        checkoutSessionToRecord(
          checkoutSession({ mode: "subscription" }),
          [],
          null,
        ),
      ),
    ).toBe(true);
  });

  it("支払い未完了の Checkout は対象外", () => {
    expect(
      isSkip(
        checkoutSessionToRecord(
          checkoutSession({ payment_status: "unpaid" }),
          [],
          null,
        ),
      ),
    ).toBe(true);
  });

  it("JPY 以外は取り込み対象外のエラーにする", () => {
    expect(() =>
      checkoutSessionToRecord(checkoutSession({ currency: "usd" }), [], null),
    ).toThrow(StripeUnsupportedPaymentError);
  });
});

describe("invoiceToRecord", () => {
  it("サブスクの請求を決済に変換する（決済日時は請求書の支払日時）", () => {
    const record = invoiceToRecord(
      invoice(),
      [invoiceLine()],
      [{ paymentIntentId: "pi_9", charge: charge({ id: "ch_9", created: 1 }) }],
    );
    if (isSkip(record)) throw new Error("skip");
    expect(record.payment).toMatchObject({
      source_type: "invoice",
      source_id: "in_1",
      kind: "subscription",
      subscription_id: "sub_1",
      payment_intent_id: "pi_9",
      charge_id: "ch_9",
      customer_name: "鈴木 一郎",
      amount: 3000,
      paid_at: "2026-12-01T01:00:00.000Z",
    });
    expect(record.items).toEqual([
      {
        product_id: "prod_2",
        price_id: "price_2",
        name: "月額会員",
        quantity: 1,
        amount: 3000,
      },
    ]);
  });

  it("サブスクに紐づかない請求書は単発として扱う", () => {
    const record = invoiceToRecord(invoice({ parent: null }), [], []);
    if (isSkip(record)) throw new Error("skip");
    expect(record.payment.kind).toBe("one_time");
    expect(record.payment.subscription_id).toBeNull();
  });

  it("複数回に分けて支払われた請求書は手数料を合計し、既定の支払いの PaymentIntent を持つ", () => {
    const record = invoiceToRecord(
      invoice(),
      [],
      [
        { paymentIntentId: "pi_a", charge: charge({ id: "ch_a" }) },
        {
          paymentIntentId: "pi_b",
          charge: charge({ id: "ch_b", balance_transaction: { fee: 20 } }),
        },
      ],
    );
    if (isSkip(record)) throw new Error("skip");
    expect(record.payment.fee).toBe(200);
    expect(record.payment.payment_intent_id).toBe("pi_a");
    expect(record.payment.charge_id).toBe("ch_a");
  });

  it("どれかの支払いの手数料が未確定なら手数料は null", () => {
    const record = invoiceToRecord(
      invoice(),
      [],
      [
        { paymentIntentId: "pi_a", charge: charge() },
        { paymentIntentId: "pi_b", charge: null },
      ],
    );
    if (isSkip(record)) throw new Error("skip");
    expect(record.payment.fee).toBeNull();
  });

  it("Stripe 外で支払われた分は決済額に含めない", () => {
    const record = invoiceToRecord(
      invoice({ amount_paid: 3000, amount_paid_off_stripe: 1000 }),
      [],
      [],
    );
    if (isSkip(record)) throw new Error("skip");
    expect(record.payment.amount).toBe(2000);
  });

  it("全額が Stripe 外で支払われた請求書は対象外", () => {
    expect(
      isSkip(
        invoiceToRecord(
          invoice({ amount_paid: 3000, amount_paid_off_stripe: 3000 }),
          [],
          [],
        ),
      ),
    ).toBe(true);
  });

  it("支払額が 0 円の請求書（トライアルなど）は対象外", () => {
    expect(isSkip(invoiceToRecord(invoice({ amount_paid: 0 }), [], []))).toBe(
      true,
    );
  });

  it("支払い済みでない請求書は対象外", () => {
    expect(isSkip(invoiceToRecord(invoice({ status: "open" }), [], []))).toBe(
      true,
    );
  });
});

describe("paymentIntentToRecord", () => {
  it("説明があれば項目名 1 件の決済にする", () => {
    const record = paymentIntentToRecord(
      paymentIntent({ description: "寄付" }),
      charge(),
    );
    if (isSkip(record)) throw new Error("skip");
    expect(record.payment).toMatchObject({
      source_type: "payment_intent",
      source_id: "pi_1",
      customer_name: "請求先 太郎",
      amount: 5000,
    });
    expect(record.items.map((i) => i.name)).toEqual(["寄付"]);
  });

  it("説明が無ければ明細なし（画面では項目名なし）にする", () => {
    const record = paymentIntentToRecord(paymentIntent(), charge());
    if (isSkip(record)) throw new Error("skip");
    expect(record.items).toEqual([]);
  });
});

describe("chargeFee", () => {
  it("残高取引が展開されていなければ null", () => {
    expect(chargeFee(charge({ balance_transaction: "txn_1" }))).toBeNull();
    expect(chargeFee(null)).toBeNull();
  });
  it("手数料 0 円は 0 のまま返す", () => {
    expect(chargeFee(charge({ balance_transaction: { fee: 0 } }))).toBe(0);
  });
});

describe("refundToRow / disputeToRow", () => {
  it("返金を行に変換する（livemode は呼び出し側から渡す）", () => {
    expect(refundToRow(refund(), true)).toEqual({
      id: "re_1",
      amount: 1000,
      status: "succeeded",
      reason: "requested_by_customer",
      refunded_at: "2026-12-02T01:00:00.000Z",
      livemode: true,
    });
  });
  it("チャージバックを行に変換する", () => {
    expect(disputeToRow(dispute())).toMatchObject({
      id: "dp_1",
      amount: 5000,
      status: "needs_response",
      livemode: false,
    });
  });
  it("JPY 以外の返金は対象外のエラーにする", () => {
    expect(() => refundToRow(refund({ currency: "usd" }), false)).toThrow(
      StripeUnsupportedPaymentError,
    );
  });
});

describe("checkoutSessionTax / invoiceTax", () => {
  it("Stripe が計算した税額を返す", () => {
    expect(
      checkoutSessionTax(
        checkoutSession({ total_details: { amount_tax: 454 } }),
      ),
    ).toBe(454);
    expect(
      invoiceTax(
        invoice({
          total: 3000,
          total_taxes: [{ amount: 200 }, { amount: 72 }],
        }),
        3000,
      ),
    ).toBe(272);
  });

  it("Stripe が 0 円と計算した税額（非課税など）は 0 のまま保存する", () => {
    expect(
      checkoutSessionTax(
        checkoutSession({
          automatic_tax: { enabled: true },
          total_details: { amount_tax: 0 },
        }),
      ),
    ).toBe(0);
    expect(
      invoiceTax(invoice({ total: 3000, total_taxes: [{ amount: 0 }] }), 3000),
    ).toBe(0);
  });

  it("Stripe が税額を計算していなければ null（画面で税込 10% として計算する）", () => {
    expect(checkoutSessionTax(checkoutSession())).toBeNull();
    expect(
      checkoutSessionTax(checkoutSession({ total_details: { amount_tax: 0 } })),
    ).toBeNull();
    expect(invoiceTax(invoice({ total: 3000 }), 3000)).toBeNull();
    expect(
      invoiceTax(invoice({ total: 3000, total_taxes: [] }), 3000),
    ).toBeNull();
  });

  it("Stripe での支払額が請求額と異なる請求書（Stripe 外の支払い・残高充当）は税額を保存しない", () => {
    const partly = invoice({ total: 11000, total_taxes: [{ amount: 1000 }] });
    expect(invoiceTax(partly, 500)).toBeNull();
    expect(invoiceTax(partly, 11000)).toBe(1000);
  });

  it("手動の 0% 税率で Stripe Tax を使わない Checkout は税込 10% の扱いになる", () => {
    expect(
      checkoutSessionTax(
        checkoutSession({
          automatic_tax: { enabled: false },
          total_details: { amount_tax: 0 },
        }),
      ),
    ).toBeNull();
  });
});
