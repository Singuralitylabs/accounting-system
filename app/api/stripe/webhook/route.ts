import { NextRequest, NextResponse } from "next/server";
import { handleStripeWebhook } from "@/app/utils/stripe/handleStripeWebhook";
import {
  createStripeGateway,
  getStripeClient,
  isLiveStripeKey,
} from "@/app/utils/stripe/stripeGateway";
import { createServiceRoleSupabase } from "@/app/utils/supabase/clients";
import {
  createStripePaymentRepository,
  getStripeEventStatus,
  recordStripeEvent,
} from "@/app/utils/supabase/stripePaymentRepository";

// Signature verification needs Node crypto and the untouched body; never cache.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// /api is outside the middleware login check (isPublicSkipPath), so the Stripe signature is the
// only authentication here.
export async function POST(request: NextRequest) {
  if (!process.env.STRIPE_SECRET_KEY) {
    console.error("STRIPE_SECRET_KEY が設定されていません。");
    return NextResponse.json({ error: "not-configured" }, { status: 500 });
  }
  const rawBody = await request.text();
  const signature = request.headers.get("stripe-signature");
  const supabase = createServiceRoleSupabase();
  const stripe = getStripeClient();

  const { status, body } = await handleStripeWebhook(rawBody, signature, {
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    expectLivemode: isLiveStripeKey(process.env.STRIPE_SECRET_KEY),
    constructEvent: (payload, sig, secret) =>
      stripe.webhooks.constructEvent(payload, sig, secret),
    stripe: createStripeGateway(stripe),
    repo: createStripePaymentRepository(supabase),
    getEventStatus: (eventId) => getStripeEventStatus(supabase, eventId),
    recordEvent: (row) => recordStripeEvent(supabase, row),
    logError: (message, error) => console.error(message, error),
  });
  return NextResponse.json(body, { status });
}
