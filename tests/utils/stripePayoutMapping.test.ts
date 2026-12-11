import { describe, expect, it } from "vitest";
import {
  canListPayoutTransactions,
  payoutToRow,
  payoutTransactionsToRows,
} from "@/app/utils/stripe/stripePayoutMapping";
import { StripeUnsupportedPaymentError } from "@/app/utils/stripe/stripePaymentMapping";
import {
  balanceTransaction,
  payout,
  payoutTransactions,
} from "./stripeTestFixtures";

describe("payoutToRow", () => {
  it("入金を行に変換する（入金日は ISO 形式）", () => {
    expect(payoutToRow(payout())).toEqual({
      id: "po_1",
      amount: 4320,
      currency: "jpy",
      status: "paid",
      automatic: true,
      reconciliation_status: "completed",
      arrival_at: "2027-01-01T00:00:00.000Z",
      stripe_created_at: "2026-12-31T00:00:00.000Z",
      failure_message: null,
      livemode: false,
    });
  });

  it("JPY 以外の入金は取り込まない", () => {
    expect(() => payoutToRow(payout({ currency: "usd" }))).toThrow(
      StripeUnsupportedPaymentError,
    );
  });
});

describe("canListPayoutTransactions", () => {
  it("照合が完了した自動入金だけ内訳を取得する", () => {
    expect(canListPayoutTransactions(payout())).toBe(true);
    expect(
      canListPayoutTransactions(
        payout({ reconciliation_status: "in_progress" }),
      ),
    ).toBe(false);
    expect(canListPayoutTransactions(payout({ automatic: false }))).toBe(false);
  });
});

describe("payoutTransactionsToRows", () => {
  it("入金自身の取引を除き、決済・返金を Charge と PaymentIntent に紐づける", () => {
    const rows = payoutTransactionsToRows(payout(), payoutTransactions());
    expect(rows.map((r) => r.id)).toEqual(["txn_1", "txn_re", "txn_adj"]);
    expect(rows[0]).toEqual({
      id: "txn_1",
      type: "charge",
      reporting_category: "charge",
      amount: 5000,
      fee: 180,
      net: 4820,
      source_id: "ch_1",
      charge_id: "ch_1",
      payment_intent_id: "pi_1",
      description: null,
      transacted_at: "2026-12-01T01:00:00.000Z",
    });
    expect(rows[1]).toMatchObject({
      source_id: "re_1",
      charge_id: "ch_1",
      payment_intent_id: "pi_1",
    });
    expect(rows[2]).toMatchObject({
      source_id: "adj_1",
      charge_id: null,
      payment_intent_id: null,
      description: "調整",
    });
  });

  it("source が展開されていなければ ID だけを残す", () => {
    const [row] = payoutTransactionsToRows(payout(), [
      balanceTransaction({ source: "ch_9" }),
    ]);
    expect(row).toMatchObject({
      source_id: "ch_9",
      charge_id: null,
      payment_intent_id: null,
    });
  });

  it("JPY 以外の取引が含まれていれば取り込まない", () => {
    expect(() =>
      payoutTransactionsToRows(payout(), [
        balanceTransaction({ currency: "usd" }),
      ]),
    ).toThrow(StripeUnsupportedPaymentError);
  });
});
