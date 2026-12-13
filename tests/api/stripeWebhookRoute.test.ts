import Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleStripeWebhook,
  type StripeProcessingDeps,
  type StripeWebhookDeps,
} from "@/app/utils/stripe/handleStripeWebhook";
import {
  StripeDuplicatePaymentError,
  type StripeGateway,
} from "@/app/utils/stripe/stripeEventProcessor";
import {
  checkoutLineItem,
  checkoutSession,
  paymentIntent,
  refund,
} from "../utils/stripeTestFixtures";

const SECRET = "whsec_test_secret";
const stripe = new Stripe("sk_test_dummy");

const payload = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "evt_1",
    object: "event",
    type: "checkout.session.completed",
    livemode: false,
    created: 1796086800,
    data: { object: { id: "cs_1", object: "checkout.session" } },
    ...overrides,
  });

const sign = (body: string, secret = SECRET) =>
  stripe.webhooks.generateTestHeaderString({ payload: body, secret });

const gateway = (): StripeGateway => ({
  retrieveCheckoutSession: vi.fn(async () => checkoutSession()),
  listCheckoutLineItems: vi.fn(async () => [checkoutLineItem()]),
  findCheckoutSessionIdByPaymentIntent: vi.fn(async () => null),
  retrieveInvoice: vi.fn(),
  listInvoiceLines: vi.fn(),
  listInvoicePaymentIntentIds: vi.fn(),
  findInvoiceIdByPaymentIntent: vi.fn(async () => null),
  retrievePaymentIntent: vi.fn(async () => paymentIntent()),
  retrieveCharge: vi.fn(),
  listRefundsForCharge: vi.fn(),
  retrieveRefund: vi.fn(),
  retrieveDispute: vi.fn(),
  retrievePayout: vi.fn(),
  listPayoutTransactions: vi.fn(),
});

const createProcessing = (
  overrides: Partial<StripeProcessingDeps> = {},
): StripeProcessingDeps => ({
  expectLivemode: false,
  stripe: gateway(),
  repo: {
    upsertPayment: vi.fn(async () => 1),
    findPaymentId: vi.fn(async () => null),
    upsertRefund: vi.fn(),
    upsertDispute: vi.fn(),
    upsertPayout: vi.fn(),
  },
  getEventStatus: vi.fn(async () => null),
  recordEvent: vi.fn(async () => {}),
  ...overrides,
});

const createWebhook = (
  processing: StripeProcessingDeps,
  overrides: Partial<StripeWebhookDeps> = {},
): StripeWebhookDeps => ({
  webhookSecret: SECRET,
  constructEvent: (body, sig, secret) =>
    stripe.webhooks.constructEvent(body, sig, secret),
  createProcessingDeps: vi.fn(() => processing),
  logError: vi.fn(),
  ...overrides,
});

describe("handleStripeWebhook", () => {
  let deps: StripeProcessingDeps;
  let webhook: StripeWebhookDeps;
  beforeEach(() => {
    deps = createProcessing();
    webhook = createWebhook(deps);
  });

  it("署名が正しいイベントを処理して記録し、200 を返す", async () => {
    const body = payload();
    const res = await handleStripeWebhook(body, sign(body), webhook);
    expect(res.status).toBe(200);
    expect(deps.repo.upsertPayment).toHaveBeenCalledTimes(1);
    expect(deps.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ id: "evt_1", status: "processed" }),
    );
  });

  it("署名ヘッダーが無ければ 400 で、何も書き込まない", async () => {
    const res = await handleStripeWebhook(payload(), null, webhook);
    expect(res.status).toBe(400);
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("別のシークレットで署名されたリクエストは 400 で、何も書き込まない", async () => {
    const body = payload();
    const res = await handleStripeWebhook(
      body,
      sign(body, "whsec_other"),
      webhook,
    );
    expect(res.status).toBe(400);
    expect(deps.repo.upsertPayment).not.toHaveBeenCalled();
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("署名検証の失敗ログに本文と署名ヘッダーを含めない", async () => {
    const body = payload({
      data: {
        object: { id: "cs_1", customer_details: { email: "a@example.com" } },
      },
    });
    const signature = sign(body, "whsec_other");
    await handleStripeWebhook(body, signature, webhook);
    const logged = JSON.stringify(vi.mocked(webhook.logError).mock.calls);
    expect(logged).not.toContain("a@example.com");
    expect(logged).not.toContain(signature);
  });

  it("署名後に本文が改ざんされたら 400", async () => {
    const body = payload();
    const res = await handleStripeWebhook(
      payload({ id: "evt_forged" }),
      sign(body),
      webhook,
    );
    expect(res.status).toBe(400);
  });

  it("シークレット未設定なら 500", async () => {
    const body = payload();
    const res = await handleStripeWebhook(
      body,
      sign(body),
      createWebhook(deps, { webhookSecret: undefined }),
    );
    expect(res.status).toBe(500);
  });

  it("処理済みのイベントの再送は何もせず 200", async () => {
    deps = createProcessing({
      getEventStatus: vi.fn(async () => "processed" as const),
    });
    webhook = createWebhook(deps);
    const body = payload();
    const res = await handleStripeWebhook(body, sign(body), webhook);
    expect(res.status).toBe(200);
    expect(deps.repo.upsertPayment).not.toHaveBeenCalled();
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("前回失敗したイベントの再送は処理し直す", async () => {
    deps = createProcessing({
      getEventStatus: vi.fn(async () => "failed" as const),
    });
    webhook = createWebhook(deps);
    const body = payload();
    const res = await handleStripeWebhook(body, sign(body), webhook);
    expect(res.status).toBe(200);
    expect(deps.repo.upsertPayment).toHaveBeenCalledTimes(1);
  });

  it("API キーとモードが異なるイベントは取り込まずに ignored として記録する", async () => {
    const body = payload({ livemode: true });
    const res = await handleStripeWebhook(body, sign(body), webhook);
    expect(res.status).toBe(200);
    expect(deps.repo.upsertPayment).not.toHaveBeenCalled();
    expect(deps.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: "ignored" }),
    );
  });

  it("処理に失敗したら failed として記録し、500 で Stripe に再送させる", async () => {
    deps.repo.upsertPayment = vi.fn(async () => {
      throw new Error("db down");
    });
    const body = payload();
    const res = await handleStripeWebhook(body, sign(body), webhook);
    expect(res.status).toBe(500);
    expect(deps.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", error_message: "db down" }),
    );
  });

  it("JPY 以外の決済は failed として記録し、再送しても直らないので 200 を返す", async () => {
    deps.stripe.retrieveCheckoutSession = vi.fn(async () =>
      checkoutSession({ currency: "usd" }),
    );
    const body = payload();
    const res = await handleStripeWebhook(body, sign(body), webhook);
    expect(res.status).toBe(200);
    expect(deps.repo.upsertPayment).not.toHaveBeenCalled();
    expect(deps.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed" }),
    );
  });
  it("署名が不正なら処理用の依存（service role クライアント）を作らない", async () => {
    const body = payload();
    await handleStripeWebhook(body, sign(body, "whsec_other"), webhook);
    expect(webhook.createProcessingDeps).not.toHaveBeenCalled();
  });

  it("署名は正しいが API キーが未設定なら 500", async () => {
    webhook = createWebhook(deps, {
      createProcessingDeps: () => {
        throw new Error("STRIPE_SECRET_KEY が設定されていません。");
      },
    });
    const body = payload();
    const res = await handleStripeWebhook(body, sign(body), webhook);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "not-configured" });
  });

  it("元の決済を特定できない返金は failed として記録し、200 を返す（再送しても直らない）", async () => {
    deps.stripe.retrieveRefund = vi.fn(async () =>
      refund({ charge: null, payment_intent: null }),
    );
    const body = payload({
      type: "refund.updated",
      data: { object: { id: "re_1", object: "refund" } },
    });
    const res = await handleStripeWebhook(body, sign(body), webhook);
    expect(res.status).toBe(200);
    expect(deps.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed" }),
    );
  });

  it("同じ PaymentIntent が別の決済として登録済みなら failed として記録し、200 を返す", async () => {
    deps.repo.upsertPayment = vi.fn(async () => {
      throw new StripeDuplicatePaymentError("登録済み");
    });
    const body = payload();
    const res = await handleStripeWebhook(body, sign(body), webhook);
    expect(res.status).toBe(200);
    expect(deps.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", error_message: "登録済み" }),
    );
  });
});
