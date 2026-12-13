// One-off import of past Stripe payments, refunds, disputes and payouts into stripe_* tables, through the same
// ingestion code as the webhook (so re-running is safe: every write is an upsert).
//
// Usage (docs/setup.md):
//   yarn stripe:backfill --since 2026-04-01 [--until 2026-12-01]
// Reads NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SECRET_KEY / STRIPE_SECRET_KEY from .env.local.
// Objects are selected by their Stripe creation time (JST dates); an invoice created before --since
// but paid after it is not picked up, so start a little earlier than needed.

import { createClient } from "@supabase/supabase-js";
import type Stripe from "stripe";
import type { Database } from "../app/lib/database.types";
import {
  ingestDispute,
  ingestInvoice,
  ingestPaymentIntent,
  ingestPayout,
  ingestRefund,
} from "../app/utils/stripe/stripeEventProcessor";
import {
  createStripeGateway,
  getStripeClient,
  isLiveStripeKey,
} from "../app/utils/stripe/stripeGateway";
import { createStripePaymentRepository } from "../app/utils/supabase/stripePaymentRepository";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const parseArgs = (argv: string[]) => {
  const get = (name: string) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const since = get("since");
  const until = get("until");
  if (!since || !DATE_PATTERN.test(since)) {
    throw new Error("--since YYYY-MM-DD を指定してください。");
  }
  if (until && !DATE_PATTERN.test(until)) {
    throw new Error("--until は YYYY-MM-DD で指定してください。");
  }
  // Dates are JST midnight.
  const toUnix = (date: string) =>
    Math.floor(new Date(`${date}T00:00:00+09:00`).getTime() / 1000);
  return {
    created: {
      gte: toUnix(since),
      ...(until ? { lt: toUnix(until) } : {}),
    },
  };
};

const main = async () => {
  const { created } = parseArgs(process.argv.slice(2));
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SECRET_KEY;
  if (!supabaseUrl || !serviceKey) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL と SUPABASE_SECRET_KEY を設定してください。",
    );
  }
  const stripe = getStripeClient();
  const livemode = isLiveStripeKey(process.env.STRIPE_SECRET_KEY);
  const supabase = createClient<Database>(supabaseUrl, serviceKey, {
    auth: { persistSession: false },
    db: { retry: false },
  });
  const deps = {
    stripe: createStripeGateway(stripe),
    repo: createStripePaymentRepository(supabase),
  };

  let failures = 0;
  const run = async <T extends { id: string }>(
    label: string,
    list: AsyncIterable<T>,
    ingest: (item: T) => Promise<unknown>,
  ) => {
    let count = 0;
    for await (const item of list) {
      try {
        await ingest(item);
        count += 1;
      } catch (error) {
        failures += 1;
        console.error(`${label} ${item.id} の取り込みに失敗しました:`, error);
      }
    }
    console.warn(`${label}: ${count} 件を処理しました。`);
  };

  // Invoices first, then every succeeded PaymentIntent, which resolves to its Checkout Session /
  // invoice (invoices done in the first pass are skipped) and is deduplicated by upsert.
  const ingestedInvoiceIds = new Set<string>();
  await run(
    "Invoice",
    stripe.invoices.list({ status: "paid", created, limit: 100 }),
    async (invoice: Stripe.Invoice) => {
      await ingestInvoice(deps, invoice.id);
      ingestedInvoiceIds.add(invoice.id);
    },
  );
  await run(
    "PaymentIntent",
    stripe.paymentIntents.list({ created, limit: 100 }),
    async (pi: Stripe.PaymentIntent) => {
      if (pi.status === "succeeded") {
        await ingestPaymentIntent(deps, pi.id, ingestedInvoiceIds);
      }
    },
  );
  await run(
    "Refund",
    stripe.refunds.list({ created, limit: 100 }),
    (refund: Stripe.Refund) => ingestRefund(deps, refund, livemode),
  );
  await run(
    "Dispute",
    stripe.disputes.list({ created, limit: 100 }),
    (dispute: Stripe.Dispute) => ingestDispute(deps, dispute.id),
  );
  await run(
    "Payout",
    stripe.payouts.list({ created, limit: 100 }),
    (payout: Stripe.Payout) =>
      ingestPayout(deps, payout.id, { withTransactions: true }),
  );

  if (failures > 0) {
    console.error(
      `${failures} 件の取り込みに失敗しました。再実行してください。`,
    );
    process.exitCode = 1;
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
