// Webhook request handling, separated from the Route Handler so it can be unit-tested with fakes
// (tests/api/stripeWebhookRoute.test.ts).
//
// Response policy (Stripe retries non-2xx for up to 3 days):
// - bad / missing signature → 400 (never retried successfully, nothing written)
// - already processed / ignored event → 200 without work (redelivery)
// - payment we deliberately do not ingest (non-JPY), a refund / dispute whose payment cannot be
//   identified, or a PaymentIntent already stored under another owner → recorded as failed, 200
//   (a retry cannot fix it)
// - any other failure → recorded as failed, 500 so Stripe retries; a later delivery reprocesses it

import type Stripe from "stripe";
import { StripeUnsupportedPaymentError } from "./stripePaymentMapping";
import {
  processStripeEvent,
  StripeDuplicatePaymentError,
  StripePaymentNotFoundError,
  type ProcessResult,
  type StripeGateway,
  type StripePaymentRepository,
} from "./stripeEventProcessor";
import type {
  StripeEventLogRow,
  StripeEventStatus,
} from "../supabase/stripePaymentRepository";

export type StripeProcessingDeps = {
  // Mode the configured API key belongs to; events of the other mode are ignored.
  expectLivemode: boolean;
  stripe: StripeGateway;
  repo: StripePaymentRepository;
  getEventStatus: (eventId: string) => Promise<StripeEventStatus | null>;
  recordEvent: (row: StripeEventLogRow) => Promise<void>;
};

export type StripeWebhookDeps = {
  webhookSecret: string | undefined;
  constructEvent: (
    payload: string,
    signature: string,
    secret: string,
  ) => Stripe.Event;
  // Built only after the signature is verified, so unauthenticated requests neither create the
  // service-role client nor learn whether the API key is configured. Throws when not configured.
  createProcessingDeps: () => StripeProcessingDeps;
  logError: (message: string, error: unknown) => void;
};

export type StripeWebhookResponse = {
  status: number;
  body: Record<string, unknown>;
};

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export const handleStripeWebhook = async (
  rawBody: string,
  signature: string | null,
  webhook: StripeWebhookDeps,
): Promise<StripeWebhookResponse> => {
  if (!webhook.webhookSecret) {
    webhook.logError("STRIPE_WEBHOOK_SECRET が設定されていません。", null);
    return { status: 500, body: { error: "not-configured" } };
  }
  if (!signature) {
    return { status: 400, body: { error: "missing-signature" } };
  }

  let event: Stripe.Event;
  try {
    // Must be the raw body: re-serialized JSON no longer matches the signature.
    event = webhook.constructEvent(rawBody, signature, webhook.webhookSecret);
  } catch (error) {
    // Message only: the SDK error carries the raw body and header, which may hold customer PII and
    // come from an unauthenticated caller.
    webhook.logError(
      "Stripe Webhook の署名検証に失敗しました:",
      errorMessage(error),
    );
    return { status: 400, body: { error: "invalid-signature" } };
  }

  let deps: StripeProcessingDeps;
  try {
    deps = webhook.createProcessingDeps();
  } catch (error) {
    webhook.logError("Stripe 取り込みの設定が不足しています:", error);
    return { status: 500, body: { error: "not-configured" } };
  }

  const baseRow = {
    id: event.id,
    type: event.type,
    livemode: event.livemode,
    stripe_created_at: new Date(event.created * 1000).toISOString(),
  };

  try {
    const previous = await deps.getEventStatus(event.id);
    if (previous === "processed" || previous === "ignored") {
      return { status: 200, body: { received: true, duplicate: true } };
    }

    let result: ProcessResult;
    if (event.livemode !== deps.expectLivemode) {
      result = {
        status: "ignored",
        message: "API キーとモード（本番 / テスト）が異なるイベント",
      };
    } else {
      result = await processStripeEvent(
        { stripe: deps.stripe, repo: deps.repo },
        event,
      );
    }
    await deps.recordEvent({
      ...baseRow,
      status: result.status,
      error_message: result.message ?? null,
    });
    return { status: 200, body: { received: true, status: result.status } };
  } catch (error) {
    const permanent =
      error instanceof StripeUnsupportedPaymentError ||
      error instanceof StripePaymentNotFoundError ||
      error instanceof StripeDuplicatePaymentError;
    webhook.logError(
      `Stripe イベント ${event.id} の処理に失敗しました:`,
      error,
    );
    try {
      await deps.recordEvent({
        ...baseRow,
        status: "failed",
        error_message: errorMessage(error),
      });
    } catch (recordError) {
      webhook.logError(
        "Stripe イベントの失敗の記録に失敗しました:",
        recordError,
      );
    }
    return permanent
      ? { status: 200, body: { received: true, status: "failed" } }
      : { status: 500, body: { error: "processing-failed" } };
  }
};
