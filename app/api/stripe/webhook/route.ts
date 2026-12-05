import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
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

// One event makes several sequential Stripe calls (5 s timeout, 1 retry each).
export const maxDuration = 60;

// /api is outside the middleware login check (isPublicSkipPath), so the Stripe signature is the
// only authentication here.
export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const signature = request.headers.get("stripe-signature");

  const { status, body } = await handleStripeWebhook(rawBody, signature, {
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    // Signature verification needs no API key.
    constructEvent: (payload, sig, secret) =>
      Stripe.webhooks.constructEvent(payload, sig, secret),
    createProcessingDeps: () => {
      const stripe = getStripeClient();
      const supabase = createServiceRoleSupabase();
      return {
        expectLivemode: isLiveStripeKey(process.env.STRIPE_SECRET_KEY),
        stripe: createStripeGateway(stripe),
        repo: createStripePaymentRepository(supabase),
        getEventStatus: (eventId) => getStripeEventStatus(supabase, eventId),
        recordEvent: (row) => recordStripeEvent(supabase, row),
      };
    },
    logError: (message, error) => console.error(message, error),
  });
  return NextResponse.json(body, { status });
}
