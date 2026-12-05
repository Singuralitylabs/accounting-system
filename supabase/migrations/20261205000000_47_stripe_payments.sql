-- Stripe payments (phase 1: read-only visibility). Rows are written only by the webhook route /
-- backfill script with the service role; authenticated users (accounting / admin) may only read.
-- Existing revenue tables (business / extra_entries) and the profit and loss statement are untouched.
-- Amounts are JPY integers (zero-decimal currency, Stripe `amount` = yen).

-- Received webhook events: idempotency and troubleshooting. The payload itself is not stored
-- (it may hold customer PII we deliberately do not keep).
CREATE TABLE stripe_events (
  id            text PRIMARY KEY,
  type          text NOT NULL,
  livemode      boolean NOT NULL,
  stripe_created_at timestamptz NOT NULL,
  status        text NOT NULL CHECK (status IN ('processed', 'ignored', 'failed')),
  error_message text,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE stripe_events IS 'Stripe Webhook の受信記録（冪等性と障害調査用）。詳細: docs/database.md 3.19';

-- One payment = one completed Checkout Session (one-off), one paid invoice (subscription / invoice),
-- or one PaymentIntent tied to neither (fallback). (source_type, source_id) is the upsert key.
CREATE TABLE stripe_payments (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_type       text NOT NULL CHECK (source_type IN ('checkout_session', 'invoice', 'payment_intent')),
  source_id         text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('one_time', 'subscription')),
  payment_intent_id text,
  charge_id         text,
  subscription_id   text,
  customer_id       text,
  customer_name     text,
  amount            bigint NOT NULL CHECK (amount >= 0),
  -- NULL = fee not known yet (no balance transaction), not zero.
  fee               bigint CHECK (fee >= 0),
  currency          text NOT NULL CHECK (currency = 'jpy'),
  paid_at           timestamptz NOT NULL,
  livemode          boolean NOT NULL,
  inserted_at       timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stripe_payments_source_key UNIQUE (source_type, source_id)
);

COMMENT ON TABLE stripe_payments IS 'Stripe の決済（1 行 = 1 決済）。顧客情報は氏名と顧客 ID のみ。詳細: docs/database.md 3.19';

CREATE INDEX idx_stripe_payments_paid_at ON stripe_payments (paid_at);
-- Backstop against storing one payment twice under different owners (e.g. a Checkout Session and
-- the invoice it created): the second upsert fails loudly instead of double counting.
CREATE UNIQUE INDEX idx_stripe_payments_payment_intent_id ON stripe_payments (payment_intent_id)
  WHERE payment_intent_id IS NOT NULL;
CREATE INDEX idx_stripe_payments_charge_id ON stripe_payments (charge_id);

CREATE TRIGGER update_stripe_payments_updated_at
    BEFORE UPDATE ON stripe_payments
    FOR EACH ROW EXECUTE PROCEDURE update_updated_at_column();

-- Line items; phase 2 assigns teams / matters per line. Replaced wholesale on every upsert.
CREATE TABLE stripe_payment_items (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payment_id  bigint NOT NULL REFERENCES stripe_payments (id) ON DELETE CASCADE,
  line_no     integer NOT NULL CHECK (line_no >= 0),
  product_id  text,
  price_id    text,
  name        text NOT NULL,
  quantity    integer,
  amount      bigint NOT NULL,
  CONSTRAINT stripe_payment_items_line_key UNIQUE (payment_id, line_no)
);

COMMENT ON TABLE stripe_payment_items IS 'Stripe 決済の明細（商品・価格・項目名）。詳細: docs/database.md 3.19';

CREATE TABLE stripe_refunds (
  id          text PRIMARY KEY,
  payment_id  bigint NOT NULL REFERENCES stripe_payments (id) ON DELETE CASCADE,
  amount      bigint NOT NULL CHECK (amount >= 0),
  status      text NOT NULL,
  reason      text,
  refunded_at timestamptz NOT NULL,
  livemode    boolean NOT NULL,
  inserted_at timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE stripe_refunds IS 'Stripe の返金（1 行 = 1 返金）。詳細: docs/database.md 3.19';

CREATE INDEX idx_stripe_refunds_payment_id ON stripe_refunds (payment_id);

CREATE TRIGGER update_stripe_refunds_updated_at
    BEFORE UPDATE ON stripe_refunds
    FOR EACH ROW EXECUTE PROCEDURE update_updated_at_column();

CREATE TABLE stripe_disputes (
  id          text PRIMARY KEY,
  payment_id  bigint NOT NULL REFERENCES stripe_payments (id) ON DELETE CASCADE,
  amount      bigint NOT NULL CHECK (amount >= 0),
  status      text NOT NULL,
  reason      text,
  disputed_at timestamptz NOT NULL,
  livemode    boolean NOT NULL,
  inserted_at timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE stripe_disputes IS 'Stripe のチャージバック（不審請求の申し立て）。詳細: docs/database.md 3.19';

CREATE INDEX idx_stripe_disputes_payment_id ON stripe_disputes (payment_id);

CREATE TRIGGER update_stripe_disputes_updated_at
    BEFORE UPDATE ON stripe_disputes
    FOR EACH ROW EXECUTE PROCEDURE update_updated_at_column();

-- RLS: read-only for accounting / admin. No write policies: writes come only from the service role,
-- and the write grants are revoked from authenticated as well (docs/database.md 5.0).
ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_payment_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_disputes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "stripe_events_select_policy" ON stripe_events
  FOR SELECT TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "stripe_payments_select_policy" ON stripe_payments
  FOR SELECT TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "stripe_payment_items_select_policy" ON stripe_payment_items
  FOR SELECT TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "stripe_refunds_select_policy" ON stripe_refunds
  FOR SELECT TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "stripe_disputes_select_policy" ON stripe_disputes
  FOR SELECT TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'));

GRANT SELECT ON TABLE stripe_events, stripe_payments, stripe_payment_items, stripe_refunds, stripe_disputes
  TO authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE stripe_events, stripe_payments, stripe_payment_items,
  stripe_refunds, stripe_disputes FROM authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE stripe_events, stripe_payments, stripe_payment_items,
  stripe_refunds, stripe_disputes TO service_role;
REVOKE ALL ON TABLE stripe_events, stripe_payments, stripe_payment_items, stripe_refunds, stripe_disputes
  FROM anon;

-- Upserts one payment and replaces its line items in a single transaction, so a retried webhook
-- never leaves a payment with half of its items. A NULL fee / customer_name in the new data keeps the
-- stored value (the fee may not be known on the first delivery). Called only by the service role.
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
    customer_id, customer_name, amount, fee, currency, paid_at, livemode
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
