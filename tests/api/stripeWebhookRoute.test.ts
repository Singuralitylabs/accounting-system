import Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleStripeWebhook,
  type StripeWebhookDeps,
} from "@/app/utils/stripe/handleStripeWebhook";
import type { StripeGateway } from "@/app/utils/stripe/stripeEventProcessor";
import {
  checkoutLineItem,
  checkoutSession,
  paymentIntent,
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
  findInvoicePaymentIntentId: vi.fn(),
  findInvoiceIdByPaymentIntent: vi.fn(async () => null),
  retrievePaymentIntent: vi.fn(async () => paymentIntent()),
  retrieveCharge: vi.fn(),
  listRefundsForCharge: vi.fn(),
  retrieveRefund: vi.fn(),
  retrieveDispute: vi.fn(),
});

const createDeps = (
  overrides: Partial<StripeWebhookDeps> = {},
): StripeWebhookDeps => ({
  webhookSecret: SECRET,
  expectLivemode: false,
  constructEvent: (body, sig, secret) =>
    stripe.webhooks.constructEvent(body, sig, secret),
  stripe: gateway(),
  repo: {
    upsertPayment: vi.fn(async () => 1),
    findPaymentId: vi.fn(async () => null),
    upsertRefund: vi.fn(),
    upsertDispute: vi.fn(),
  },
  getEventStatus: vi.fn(async () => null),
  recordEvent: vi.fn(async () => {}),
  logError: vi.fn(),
  ...overrides,
});

describe("handleStripeWebhook", () => {
  let deps: StripeWebhookDeps;
  beforeEach(() => {
    deps = createDeps();
  });

  it("署名が正しいイベントを処理して記録し、200 を返す", async () => {
    const body = payload();
    const res = await handleStripeWebhook(body, sign(body), deps);
    expect(res.status).toBe(200);
    expect(deps.repo.upsertPayment).toHaveBeenCalledTimes(1);
    expect(deps.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ id: "evt_1", status: "processed" }),
    );
  });

  it("署名ヘッダーが無ければ 400 で、何も書き込まない", async () => {
    const res = await handleStripeWebhook(payload(), null, deps);
    expect(res.status).toBe(400);
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("別のシークレットで署名されたリクエストは 400 で、何も書き込まない", async () => {
    const body = payload();
    const res = await handleStripeWebhook(
      body,
      sign(body, "whsec_other"),
      deps,
    );
    expect(res.status).toBe(400);
    expect(deps.repo.upsertPayment).not.toHaveBeenCalled();
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("署名後に本文が改ざんされたら 400", async () => {
    const body = payload();
    const res = await handleStripeWebhook(
      payload({ id: "evt_forged" }),
      sign(body),
      deps,
    );
    expect(res.status).toBe(400);
  });

  it("シークレット未設定なら 500", async () => {
    const body = payload();
    const res = await handleStripeWebhook(
      body,
      sign(body),
      createDeps({ webhookSecret: undefined }),
    );
    expect(res.status).toBe(500);
  });

  it("処理済みのイベントの再送は何もせず 200", async () => {
    deps = createDeps({
      getEventStatus: vi.fn(async () => "processed" as const),
    });
    const body = payload();
    const res = await handleStripeWebhook(body, sign(body), deps);
    expect(res.status).toBe(200);
    expect(deps.repo.upsertPayment).not.toHaveBeenCalled();
    expect(deps.recordEvent).not.toHaveBeenCalled();
  });

  it("前回失敗したイベントの再送は処理し直す", async () => {
    deps = createDeps({ getEventStatus: vi.fn(async () => "failed" as const) });
    const body = payload();
    const res = await handleStripeWebhook(body, sign(body), deps);
    expect(res.status).toBe(200);
    expect(deps.repo.upsertPayment).toHaveBeenCalledTimes(1);
  });

  it("API キーとモードが異なるイベントは取り込まずに ignored として記録する", async () => {
    const body = payload({ livemode: true });
    const res = await handleStripeWebhook(body, sign(body), deps);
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
    const res = await handleStripeWebhook(body, sign(body), deps);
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
    const res = await handleStripeWebhook(body, sign(body), deps);
    expect(res.status).toBe(200);
    expect(deps.repo.upsertPayment).not.toHaveBeenCalled();
    expect(deps.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed" }),
    );
  });
});
