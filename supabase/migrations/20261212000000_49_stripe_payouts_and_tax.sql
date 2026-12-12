-- Stripe payouts (transfers from the Stripe balance to the association's bank account) with the balance
-- transactions each payout settles, so accounting can see the fees / adjustments and the breakdown of
-- every deposit. Written only by the webhook route / backfill script with the service role;
-- accounting / admin may only read. Also adds the Stripe-computed consumption tax of each payment.
-- Amounts are JPY integers.

CREATE TABLE stripe_payouts (
  id                    text PRIMARY KEY,
  amount                bigint NOT NULL,
  currency              text NOT NULL CHECK (currency = 'jpy'),
  status                text NOT NULL,
  -- Only automatic payouts have a per-payout transaction list in Stripe.
  automatic             boolean NOT NULL,
  reconciliation_status text NOT NULL,
  arrival_at            timestamptz NOT NULL,
  stripe_created_at     timestamptz NOT NULL,
  failure_message       text,
  livemode              boolean NOT NULL,
  -- NULL until the transactions have been fetched (Stripe lists them only after reconciliation).
  transactions_synced_at timestamptz,
  inserted_at           timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE stripe_payouts IS 'Stripe の入金（Stripe 残高から銀行口座への振込）。詳細: docs/database.md 3.19';

CREATE INDEX idx_stripe_payouts_arrival_at ON stripe_payouts (arrival_at);

CREATE TRIGGER update_stripe_payouts_updated_at
    BEFORE UPDATE ON stripe_payouts
    FOR EACH ROW EXECUTE PROCEDURE update_updated_at_column();

-- One row = one balance transaction settled by the payout (the payout's own transaction excluded).
-- Linked to stripe_payments at read time (charge_id, or source_id via stripe_refunds / stripe_disputes),
-- so the arrival order of payments and payouts does not matter. Replaced wholesale on every sync.
CREATE TABLE stripe_payout_transactions (
  id                 text PRIMARY KEY,
  payout_id          text NOT NULL REFERENCES stripe_payouts (id) ON DELETE CASCADE,
  type               text NOT NULL,
  reporting_category text NOT NULL,
  amount             bigint NOT NULL,
  fee                bigint NOT NULL,
  net                bigint NOT NULL,
  source_id          text,
  charge_id          text,
  description        text,
  transacted_at      timestamptz NOT NULL
);

COMMENT ON TABLE stripe_payout_transactions IS 'Stripe の入金に含まれる残高取引（決済・返金・手数料・調整など）。詳細: docs/database.md 3.19';

CREATE INDEX idx_stripe_payout_transactions_payout_id ON stripe_payout_transactions (payout_id);

ALTER TABLE stripe_payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_payout_transactions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "stripe_payouts_select_policy" ON stripe_payouts
  FOR SELECT TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "stripe_payout_transactions_select_policy" ON stripe_payout_transactions
  FOR SELECT TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'));

GRANT SELECT ON TABLE stripe_payouts, stripe_payout_transactions TO authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE stripe_payouts, stripe_payout_transactions
  FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE stripe_payouts, stripe_payout_transactions TO service_role;
REVOKE ALL ON TABLE stripe_payouts, stripe_payout_transactions FROM anon;

-- Upserts one payout and, when p_transactions is a JSON array, replaces its transactions in the same
-- transaction. NULL p_transactions keeps the stored ones (the list is not available before
-- reconciliation, and a later status-only event must not wipe it). Called only by the service role.
CREATE OR REPLACE FUNCTION public.upsert_stripe_payout(p_payout jsonb, p_transactions jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  -- A JSON null (as opposed to SQL NULL) means the same: keep the stored list.
  IF jsonb_typeof(p_transactions) = 'null' THEN
    p_transactions := NULL;
  END IF;
  IF p_transactions IS NOT NULL AND jsonb_typeof(p_transactions) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'p_transactions must be a JSON array or NULL' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.stripe_payouts AS sp (
    id, amount, currency, status, automatic, reconciliation_status, arrival_at, stripe_created_at,
    failure_message, livemode, transactions_synced_at
  )
  VALUES (
    p_payout->>'id',
    (p_payout->>'amount')::bigint,
    p_payout->>'currency',
    p_payout->>'status',
    (p_payout->>'automatic')::boolean,
    p_payout->>'reconciliation_status',
    (p_payout->>'arrival_at')::timestamptz,
    (p_payout->>'stripe_created_at')::timestamptz,
    p_payout->>'failure_message',
    (p_payout->>'livemode')::boolean,
    CASE WHEN p_transactions IS NULL THEN NULL ELSE now() END
  )
  ON CONFLICT (id) DO UPDATE SET
    amount                 = EXCLUDED.amount,
    currency               = EXCLUDED.currency,
    status                 = EXCLUDED.status,
    automatic              = EXCLUDED.automatic,
    reconciliation_status  = EXCLUDED.reconciliation_status,
    arrival_at             = EXCLUDED.arrival_at,
    stripe_created_at      = EXCLUDED.stripe_created_at,
    failure_message        = EXCLUDED.failure_message,
    livemode               = EXCLUDED.livemode,
    transactions_synced_at = COALESCE(EXCLUDED.transactions_synced_at, sp.transactions_synced_at);

  IF p_transactions IS NULL THEN
    RETURN;
  END IF;

  DELETE FROM public.stripe_payout_transactions WHERE payout_id = p_payout->>'id';

  INSERT INTO public.stripe_payout_transactions (
    id, payout_id, type, reporting_category, amount, fee, net, source_id, charge_id, description,
    transacted_at
  )
  SELECT t->>'id', p_payout->>'id', t->>'type', t->>'reporting_category', (t->>'amount')::bigint,
         (t->>'fee')::bigint, (t->>'net')::bigint, t->>'source_id', t->>'charge_id',
         t->>'description', (t->>'transacted_at')::timestamptz
    FROM jsonb_array_elements(p_transactions) AS t
  -- A transaction belongs to one payout; should Stripe ever list it under another, the latest sync wins.
  ON CONFLICT (id) DO UPDATE SET
    payout_id          = EXCLUDED.payout_id,
    type               = EXCLUDED.type,
    reporting_category = EXCLUDED.reporting_category,
    amount             = EXCLUDED.amount,
    fee                = EXCLUDED.fee,
    net                = EXCLUDED.net,
    source_id          = EXCLUDED.source_id,
    charge_id          = EXCLUDED.charge_id,
    description        = EXCLUDED.description,
    transacted_at      = EXCLUDED.transacted_at;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_stripe_payout(jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_stripe_payout(jsonb, jsonb) TO service_role;

-- Consumption tax that Stripe itself computed (tax rates / Stripe Tax). NULL = Stripe has no tax for
-- the payment; the app then treats the amount as 10% tax-inclusive (docs/specification.md 4.21.3).
ALTER TABLE stripe_payments ADD COLUMN tax bigint CHECK (tax >= 0);

-- Same as migration 47 plus `tax`. Tax is always known when the payment is ingested, so a redelivery
-- overwrites it instead of keeping the stored value.
CREATE OR REPLACE FUNCTION public.upsert_stripe_payment(p_payment jsonb, p_items jsonb)
RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_id bigint;
BEGIN
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'p_items must be a JSON array' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.stripe_payments AS sp (
    source_type, source_id, kind, payment_intent_id, charge_id, subscription_id,
    customer_id, customer_name, amount, fee, tax, currency, paid_at, livemode
  )
  VALUES (
    p_payment->>'source_type',
    p_payment->>'source_id',
    p_payment->>'kind',
    p_payment->>'payment_intent_id',
    p_payment->>'charge_id',
    p_payment->>'subscription_id',
    p_payment->>'customer_id',
    p_payment->>'customer_name',
    (p_payment->>'amount')::bigint,
    (p_payment->>'fee')::bigint,
    (p_payment->>'tax')::bigint,
    p_payment->>'currency',
    (p_payment->>'paid_at')::timestamptz,
    (p_payment->>'livemode')::boolean
  )
  ON CONFLICT (source_type, source_id) DO UPDATE SET
    kind              = EXCLUDED.kind,
    payment_intent_id = COALESCE(EXCLUDED.payment_intent_id, sp.payment_intent_id),
    charge_id         = COALESCE(EXCLUDED.charge_id, sp.charge_id),
    subscription_id   = COALESCE(EXCLUDED.subscription_id, sp.subscription_id),
    customer_id       = COALESCE(EXCLUDED.customer_id, sp.customer_id),
    customer_name     = COALESCE(EXCLUDED.customer_name, sp.customer_name),
    amount            = EXCLUDED.amount,
    fee               = COALESCE(EXCLUDED.fee, sp.fee),
    tax               = EXCLUDED.tax,
    currency          = EXCLUDED.currency,
    paid_at           = EXCLUDED.paid_at,
    livemode          = EXCLUDED.livemode
  RETURNING sp.id INTO v_id;

  DELETE FROM public.stripe_payment_items WHERE payment_id = v_id;

  INSERT INTO public.stripe_payment_items (payment_id, line_no, product_id, price_id, name, quantity, amount)
  SELECT v_id, (i.ordinality - 1)::integer, i.item->>'product_id', i.item->>'price_id', i.item->>'name',
         (i.item->>'quantity')::integer, (i.item->>'amount')::bigint
    FROM jsonb_array_elements(p_items) WITH ORDINALITY AS i (item, ordinality);

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_stripe_payment(jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_stripe_payment(jsonb, jsonb) TO service_role;
