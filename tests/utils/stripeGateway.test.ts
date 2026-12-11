import { describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { createStripeGateway } from "@/app/utils/stripe/stripeGateway";

const fakeStripe = (sessions: { id: string; mode: string }[]) => {
  const list = vi.fn(() => ({
    autoPagingToArray: async () => sessions,
  }));
  return {
    stripe: { checkout: { sessions: { list } } } as unknown as Stripe,
    list,
  };
};

describe("findCheckoutSessionIdByPaymentIntent", () => {
  it("mode が payment の Checkout Session を決済の持ち主として返す", async () => {
    const { stripe, list } = fakeStripe([{ id: "cs_pay", mode: "payment" }]);
    await expect(
      createStripeGateway(stripe).findCheckoutSessionIdByPaymentIntent("pi_1"),
    ).resolves.toBe("cs_pay");
    expect(list).toHaveBeenCalledWith({ payment_intent: "pi_1", limit: 100 });
  });

  it("サブスク（mode が subscription）の Checkout Session は持ち主にせず、請求書の決済として扱わせる", async () => {
    const { stripe } = fakeStripe([{ id: "cs_sub", mode: "subscription" }]);
    await expect(
      createStripeGateway(stripe).findCheckoutSessionIdByPaymentIntent("pi_1"),
    ).resolves.toBeNull();
  });

  it("サブスクと単発のセッションが両方見つかったら、単発のセッションを返す", async () => {
    const { stripe } = fakeStripe([
      { id: "cs_sub", mode: "subscription" },
      { id: "cs_pay", mode: "payment" },
    ]);
    await expect(
      createStripeGateway(stripe).findCheckoutSessionIdByPaymentIntent("pi_1"),
    ).resolves.toBe("cs_pay");
  });

  it("セッションが無ければ null", async () => {
    const { stripe } = fakeStripe([]);
    await expect(
      createStripeGateway(stripe).findCheckoutSessionIdByPaymentIntent("pi_1"),
    ).resolves.toBeNull();
  });
});

describe("listPayoutTransactions", () => {
  it("入金に含まれる残高取引を source を展開して全件取得する", async () => {
    const transactions = [{ id: "txn_1" }];
    const list = vi.fn(() => ({
      autoPagingToArray: async () => transactions,
    }));
    const stripe = { balanceTransactions: { list } } as unknown as Stripe;
    await expect(
      createStripeGateway(stripe).listPayoutTransactions("po_1"),
    ).resolves.toBe(transactions);
    expect(list).toHaveBeenCalledWith({
      payout: "po_1",
      limit: 100,
      expand: ["data.source"],
    });
  });
});
