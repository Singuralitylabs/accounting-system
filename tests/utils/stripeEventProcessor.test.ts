import type Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  processStripeEvent,
  StripePaymentNotFoundError,
  type StripeGateway,
  type StripePaymentRepository,
} from "@/app/utils/stripe/stripeEventProcessor";
import type { StripePaymentRecord } from "@/app/utils/stripe/stripePaymentMapping";
import type { StripePayoutRecord } from "@/app/utils/stripe/stripePayoutMapping";
import {
  charge,
  checkoutLineItem,
  checkoutSession,
  dispute,
  invoice,
  invoiceLine,
  paymentIntent,
  payout,
  payoutTransactions,
  refund,
} from "./stripeTestFixtures";

const event = (type: string, id: string, livemode = false) =>
  ({
    id: "evt_1",
    type,
    livemode,
    created: 0,
    data: { object: { id } },
  }) as unknown as Stripe.Event;

// In-memory repository keyed like the DB: (source_type, source_id) for payments, id for refunds.
const createFakeRepo = () => {
  const payments = new Map<
    string,
    { id: number; record: StripePaymentRecord }
  >();
  const refunds = new Map<string, { paymentId: number }>();
  const disputes = new Map<string, { paymentId: number }>();
  const payouts = new Map<string, StripePayoutRecord>();
  let nextId = 1;
  const repo: StripePaymentRepository = {
    upsertPayment: vi.fn(async (record: StripePaymentRecord) => {
      const key = `${record.payment.source_type}:${record.payment.source_id}`;
      const existing = payments.get(key);
      const id = existing?.id ?? nextId++;
      payments.set(key, { id, record });
      return id;
    }),
    findPaymentId: vi.fn(async ({ chargeId, paymentIntentId }) => {
      for (const { id, record } of Array.from(payments.values())) {
        if (
          (chargeId && record.payment.charge_id === chargeId) ||
          (paymentIntentId &&
            record.payment.payment_intent_id === paymentIntentId)
        ) {
          return id;
        }
      }
      return null;
    }),
    upsertRefund: vi.fn(async (paymentId, row) => {
      refunds.set(row.id, { paymentId });
    }),
    upsertDispute: vi.fn(async (paymentId, row) => {
      disputes.set(row.id, { paymentId });
    }),
    upsertPayout: vi.fn(async (record: StripePayoutRecord) => {
      // Mirrors upsert_stripe_payout: null transactions keep the stored list.
      const stored = payouts.get(record.payout.id);
      payouts.set(record.payout.id, {
        payout: record.payout,
        transactions: record.transactions ?? stored?.transactions ?? null,
      });
    }),
  };
  return { repo, payments, refunds, disputes, payouts };
};

const createFakeStripe = (
  overrides: Partial<StripeGateway> = {},
): StripeGateway => ({
  retrieveCheckoutSession: vi.fn(async () => checkoutSession()),
  listCheckoutLineItems: vi.fn(async () => [checkoutLineItem()]),
  findCheckoutSessionIdByPaymentIntent: vi.fn(async () => null),
  retrieveInvoice: vi.fn(async () => invoice()),
  listInvoiceLines: vi.fn(async () => [invoiceLine()]),
  listInvoicePaymentIntentIds: vi.fn(async () => ["pi_inv"]),
  findInvoiceIdByPaymentIntent: vi.fn(async () => null),
  retrievePaymentIntent: vi.fn(async (id: string) => paymentIntent({ id })),
  retrieveCharge: vi.fn(async () => charge()),
  listRefundsForCharge: vi.fn(async () => [refund()]),
  retrieveRefund: vi.fn(async () => refund()),
  retrieveDispute: vi.fn(async () => dispute()),
  retrievePayout: vi.fn(async () => payout()),
  listPayoutTransactions: vi.fn(async () => payoutTransactions()),
  ...overrides,
});

describe("processStripeEvent", () => {
  let fake: ReturnType<typeof createFakeRepo>;
  beforeEach(() => {
    fake = createFakeRepo();
  });

  it("checkout.session.completed で単発決済を 1 件保存する", async () => {
    const stripe = createFakeStripe();
    const result = await processStripeEvent(
      { stripe, repo: fake.repo },
      event("checkout.session.completed", "cs_1"),
    );
    expect(result.status).toBe("processed");
    expect(fake.payments.size).toBe(1);
    expect(stripe.retrievePaymentIntent).toHaveBeenCalledWith("pi_1");
  });

  it("同じイベントを 2 回処理しても決済は 1 件のまま", async () => {
    const stripe = createFakeStripe();
    const deps = { stripe, repo: fake.repo };
    await processStripeEvent(deps, event("checkout.session.completed", "cs_1"));
    await processStripeEvent(deps, event("checkout.session.completed", "cs_1"));
    expect(fake.payments.size).toBe(1);
  });

  it("Checkout 経由の payment_intent.succeeded は Checkout Session として保存し、二重にならない", async () => {
    const stripe = createFakeStripe({
      findCheckoutSessionIdByPaymentIntent: vi.fn(async () => "cs_1"),
    });
    const deps = { stripe, repo: fake.repo };
    await processStripeEvent(deps, event("payment_intent.succeeded", "pi_1"));
    await processStripeEvent(deps, event("checkout.session.completed", "cs_1"));
    expect(Array.from(fake.payments.keys())).toEqual(["checkout_session:cs_1"]);
  });

  it("請求書に紐づく payment_intent.succeeded は請求書として保存する", async () => {
    const stripe = createFakeStripe({
      findInvoiceIdByPaymentIntent: vi.fn(async () => "in_1"),
    });
    const deps = { stripe, repo: fake.repo };
    await processStripeEvent(deps, event("payment_intent.succeeded", "pi_inv"));
    await processStripeEvent(deps, event("invoice.paid", "in_1"));
    expect(Array.from(fake.payments.keys())).toEqual(["invoice:in_1"]);
  });

  it("payment_intent.succeeded から請求書に進むとき、確認済みの Checkout Session の検索を繰り返さない", async () => {
    const stripe = createFakeStripe({
      findInvoiceIdByPaymentIntent: vi.fn(async () => "in_1"),
    });
    await processStripeEvent(
      { stripe, repo: fake.repo },
      event("payment_intent.succeeded", "pi_inv"),
    );
    expect(stripe.findCheckoutSessionIdByPaymentIntent).toHaveBeenCalledTimes(
      1,
    );
    expect(Array.from(fake.payments.keys())).toEqual(["invoice:in_1"]);
  });

  it("Checkout にも請求書にも紐づかない PaymentIntent は単独で保存する", async () => {
    const stripe = createFakeStripe();
    await processStripeEvent(
      { stripe, repo: fake.repo },
      event("payment_intent.succeeded", "pi_solo"),
    );
    expect(Array.from(fake.payments.keys())).toEqual([
      "payment_intent:pi_solo",
    ]);
  });

  it("サブスクの Checkout 完了は無視する（invoice.paid で取り込む）", async () => {
    const stripe = createFakeStripe({
      retrieveCheckoutSession: vi.fn(async () =>
        checkoutSession({ mode: "subscription", payment_intent: null }),
      ),
    });
    const result = await processStripeEvent(
      { stripe, repo: fake.repo },
      event("checkout.session.completed", "cs_sub"),
    );
    expect(result.status).toBe("ignored");
    expect(fake.payments.size).toBe(0);
  });

  it("charge.refunded で Charge の返金をすべて保存する", async () => {
    const stripe = createFakeStripe({
      listRefundsForCharge: vi.fn(async () => [
        refund(),
        refund({ id: "re_2", amount: 500 }),
      ]),
    });
    const deps = { stripe, repo: fake.repo };
    await processStripeEvent(deps, event("checkout.session.completed", "cs_1"));
    await processStripeEvent(deps, event("charge.refunded", "ch_1"));
    expect(Array.from(fake.refunds.keys())).toEqual(["re_1", "re_2"]);
  });

  it("元の決済が未登録の返金は、先に決済を取り込んでから保存する（到着順に依存しない）", async () => {
    const stripe = createFakeStripe({
      findCheckoutSessionIdByPaymentIntent: vi.fn(async () => "cs_1"),
    });
    await processStripeEvent(
      { stripe, repo: fake.repo },
      event("refund.created", "re_1"),
    );
    expect(fake.payments.size).toBe(1);
    expect(fake.refunds.get("re_1")).toEqual({ paymentId: 1 });
  });

  it("元の決済を特定できない返金は StripePaymentNotFoundError にする", async () => {
    const stripe = createFakeStripe({
      retrieveRefund: vi.fn(async () =>
        refund({ charge: null, payment_intent: null }),
      ),
    });
    await expect(
      processStripeEvent(
        { stripe, repo: fake.repo },
        event("refund.updated", "re_1"),
      ),
    ).rejects.toThrow(StripePaymentNotFoundError);
  });

  it("チャージバックを元の決済に紐づけて保存する", async () => {
    const stripe = createFakeStripe();
    const deps = { stripe, repo: fake.repo };
    await processStripeEvent(deps, event("checkout.session.completed", "cs_1"));
    await processStripeEvent(deps, event("charge.dispute.created", "dp_1"));
    expect(fake.disputes.get("dp_1")).toEqual({ paymentId: 1 });
  });

  it("Checkout で発行された請求書の invoice.paid は Checkout Session の決済として 1 件にまとめる", async () => {
    const stripe = createFakeStripe({
      listInvoicePaymentIntentIds: vi.fn(async () => ["pi_1"]),
      findCheckoutSessionIdByPaymentIntent: vi.fn(async (pi: string) =>
        pi === "pi_1" ? "cs_1" : null,
      ),
    });
    const deps = { stripe, repo: fake.repo };
    await processStripeEvent(deps, event("checkout.session.completed", "cs_1"));
    await processStripeEvent(deps, event("invoice.paid", "in_1"));
    expect(Array.from(fake.payments.keys())).toEqual(["checkout_session:cs_1"]);
  });

  it("charge.updated で後から確定した手数料を反映する", async () => {
    let fee: number | null = null;
    const stripe = createFakeStripe({
      findCheckoutSessionIdByPaymentIntent: vi.fn(async () => "cs_1"),
      retrievePaymentIntent: vi.fn(async (id: string) =>
        paymentIntent({
          id,
          latest_charge: charge({
            balance_transaction: fee === null ? null : { fee },
          }),
        }),
      ),
    });
    const deps = { stripe, repo: fake.repo };
    await processStripeEvent(deps, event("checkout.session.completed", "cs_1"));
    expect(
      fake.payments.get("checkout_session:cs_1")?.record.payment.fee,
    ).toBeNull();
    fee = 180;
    const result = await processStripeEvent(
      deps,
      event("charge.updated", "ch_1"),
    );
    expect(result.status).toBe("processed");
    expect(fake.payments.get("checkout_session:cs_1")?.record.payment.fee).toBe(
      180,
    );
  });

  it("成功していない Charge の charge.updated は無視する", async () => {
    const stripe = createFakeStripe({
      retrieveCharge: vi.fn(async () => charge({ status: "pending" })),
    });
    const result = await processStripeEvent(
      { stripe, repo: fake.repo },
      event("charge.updated", "ch_1"),
    );
    expect(result.status).toBe("ignored");
  });

  it("請求書の既定でない支払いへの返金も、請求書の決済に紐づける", async () => {
    const stripe = createFakeStripe({
      listInvoicePaymentIntentIds: vi.fn(async () => ["pi_a", "pi_b"]),
      findInvoiceIdByPaymentIntent: vi.fn(async () => "in_1"),
      retrieveRefund: vi.fn(async () =>
        refund({ charge: "ch_b", payment_intent: "pi_b" }),
      ),
    });
    const deps = { stripe, repo: fake.repo };
    await processStripeEvent(deps, event("invoice.paid", "in_1"));
    await processStripeEvent(deps, event("refund.created", "re_1"));
    expect(fake.payments.size).toBe(1);
    expect(fake.refunds.get("re_1")).toEqual({ paymentId: 1 });
  });

  it("照合済みの自動入金は入金と内訳（入金自身の取引を除く）を保存する", async () => {
    const stripe = createFakeStripe();
    const result = await processStripeEvent(
      { stripe, repo: fake.repo },
      event("payout.reconciliation_completed", "po_1"),
    );
    expect(result.status).toBe("processed");
    expect(stripe.listPayoutTransactions).toHaveBeenCalledWith("po_1");
    const stored = fake.payouts.get("po_1");
    expect(stored?.payout.amount).toBe(4320);
    expect(stored?.transactions?.map((t) => t.id)).toEqual([
      "txn_1",
      "txn_re",
      "txn_adj",
    ]);
  });

  it("内訳の取得に失敗しても、照合済みの状態は保存してからエラーにする", async () => {
    const stripe = createFakeStripe({
      listPayoutTransactions: vi.fn(async () => {
        throw new Error("permission");
      }),
    });
    await expect(
      processStripeEvent(
        { stripe, repo: fake.repo },
        event("payout.reconciliation_completed", "po_1"),
      ),
    ).rejects.toThrow("permission");
    const stored = fake.payouts.get("po_1");
    expect(stored?.payout.reconciliation_status).toBe("completed");
    expect(stored?.transactions).toBeNull();
  });

  it("照合完了以外の入金イベントは内訳を取得せず、保存済みの内訳を残す", async () => {
    const deps = { stripe: createFakeStripe(), repo: fake.repo };
    await processStripeEvent(
      deps,
      event("payout.reconciliation_completed", "po_1"),
    );
    const pending = createFakeStripe({
      retrievePayout: vi.fn(async () => payout({ status: "paid" })),
    });
    await processStripeEvent(
      { stripe: pending, repo: fake.repo },
      event("payout.updated", "po_1"),
    );
    expect(pending.listPayoutTransactions).not.toHaveBeenCalled();
    expect(fake.payouts.get("po_1")?.transactions).toHaveLength(3);
  });

  it("照合が完了していない入金・手動の入金は内訳を取得しない", async () => {
    const pendingStripe = createFakeStripe({
      retrievePayout: vi.fn(async () =>
        payout({ reconciliation_status: "in_progress" }),
      ),
    });
    await processStripeEvent(
      { stripe: pendingStripe, repo: fake.repo },
      event("payout.reconciliation_completed", "po_1"),
    );
    expect(pendingStripe.listPayoutTransactions).not.toHaveBeenCalled();
    const stripe = createFakeStripe({
      retrievePayout: vi.fn(async () => payout({ automatic: false })),
    });
    await processStripeEvent(
      { stripe, repo: fake.repo },
      event("payout.reconciliation_completed", "po_1"),
    );
    expect(stripe.listPayoutTransactions).not.toHaveBeenCalled();
    expect(fake.payouts.get("po_1")?.transactions).toBeNull();
  });

  it("対象外のイベントは ignored を返す", async () => {
    const result = await processStripeEvent(
      { stripe: createFakeStripe(), repo: fake.repo },
      event("customer.created", "cus_1"),
    );
    expect(result.status).toBe("ignored");
  });
});
