// Webhook request handling, separated from the Route Handler so it can be unit-tested with fakes
// (tests/api/stripeWebhookRoute.test.ts).
//
// Response policy (Stripe retries non-2xx for up to 3 days):
// - bad / missing signature → 400 (never retried successfully, nothing written)
// - already processed / ignored event → 200 without work (redelivery)
// - payment we deliberately do not ingest (non-JPY) → recorded as failed, 200 (a retry cannot fix it)
// - any other failure → recorded as failed, 500 so Stripe retries; a later delivery reprocesses it

import type Stripe from "stripe";
import { StripeUnsupportedPaymentError } from "./stripePaymentMapping";
import {
  processStripeEvent,
  type ProcessResult,
  type StripeGateway,
  type StripePaymentRepository,
} from "./stripeEventProcessor";
import type {
  StripeEventLogRow,
  StripeEventStatus,
} from "../supabase/stripePaymentRepository";

export type StripeWebhookDeps = {
  webhookSecret: string | undefined;
  // Mode the configured API key belongs to; events of the other mode are ignored.
  expectLivemode: boolean;
  constructEvent: (
    payload: string,
    signature: string,
    secret: string,
  ) => Stripe.Event;
  stripe: StripeGateway;
  repo: StripePaymentRepository;
  getEventStatus: (eventId: string) => Promise<StripeEventStatus | null>;
  recordEvent: (row: StripeEventLogRow) => Promise<void>;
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
  deps: StripeWebhookDeps,
): Promise<StripeWebhookResponse> => {
  if (!deps.webhookSecret) {
    deps.logError("STRIPE_WEBHOOK_SECRET が設定されていません。", null);
    return { status: 500, body: { error: "not-configured" } };
  }
  if (!signature) {
    return { status: 400, body: { error: "missing-signature" } };
  }

  let event: Stripe.Event;
  try {
    // Must be the raw body: re-serialized JSON no longer matches the signature.
    event = deps.constructEvent(rawBody, signature, deps.webhookSecret);
  } catch (error) {
    deps.logError("Stripe Webhook の署名検証に失敗しました:", error);
    return { status: 400, body: { error: "invalid-signature" } };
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
    const unsupported = error instanceof StripeUnsupportedPaymentError;
    deps.logError(`Stripe イベント ${event.id} の処理に失敗しました:`, error);
    try {
      await deps.recordEvent({
        ...baseRow,
        status: "failed",
        error_message: errorMessage(error),
      });
    } catch (recordError) {
      deps.logError("Stripe イベントの失敗の記録に失敗しました:", recordError);
    }
    return unsupported
      ? { status: 200, body: { received: true, status: "failed" } }
      : { status: 500, body: { error: "processing-failed" } };
  }
};
