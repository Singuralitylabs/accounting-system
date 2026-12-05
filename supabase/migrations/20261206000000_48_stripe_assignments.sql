-- Stripe phase 2: route Stripe payments to teams / matters and feed them into the profit and loss
-- statement (docs/database.md 3.20, 5.19).
--
--   - stripe_item_mappings: Stripe product (or price) -> team / matter. A price-level row wins over
--     the product-level row of the same product.
--   - stripe_payment_assignments: per-payment override, for payments the mapping cannot resolve
--     (no product, or items mapped to different teams) and one-off exceptions.
--   - get_stripe_pl_payments: the payment / refund amounts the statement needs, without customer
--     data, so teamleaders (who cannot read stripe_payments) see Stripe revenue too.
--   - profit_loss_closing_lines / profit_loss_closing_dismissals / apply_profit_loss_closing_diffs:
--     accept the Stripe line types so closed months snapshot them and post-closing changes are detected.
-- Team / matter resolution itself is TypeScript (app/utils/stripeAssignment.ts).

CREATE TABLE stripe_item_mappings (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id  text NOT NULL CHECK (char_length(product_id) > 0),
  -- NULL = every price of the product.
  price_id    text CHECK (price_id IS NULL OR char_length(price_id) > 0),
  -- Item name seen when the row was registered; display only (resolution uses the ids).
  item_name   text NOT NULL,
  team        text NOT NULL CHECK (btrim(team) <> ''),
  -- Deleting the matter keeps the team routing.
  matter_id   bigint REFERENCES matters (id) ON DELETE SET NULL,
  inserted_at timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE stripe_item_mappings IS 'Stripe の商品（価格）ID → チーム・案件の振り分け表。価格単位の行が同じ商品の商品単位の行より優先。詳細: docs/database.md 3.20';

CREATE UNIQUE INDEX idx_stripe_item_mappings_product ON stripe_item_mappings (product_id)
  WHERE price_id IS NULL;
CREATE UNIQUE INDEX idx_stripe_item_mappings_price ON stripe_item_mappings (price_id)
  WHERE price_id IS NOT NULL;
CREATE INDEX idx_stripe_item_mappings_matter_id ON stripe_item_mappings (matter_id);

CREATE TRIGGER update_stripe_item_mappings_updated_at
    BEFORE UPDATE ON stripe_item_mappings
    FOR EACH ROW EXECUTE PROCEDURE update_updated_at_column();

CREATE TABLE stripe_payment_assignments (
  payment_id  bigint PRIMARY KEY REFERENCES stripe_payments (id) ON DELETE CASCADE,
  team        text NOT NULL CHECK (btrim(team) <> ''),
  matter_id   bigint REFERENCES matters (id) ON DELETE SET NULL,
  inserted_at timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE stripe_payment_assignments IS 'Stripe 決済 1 件単位のチーム・案件の割り当て（振り分け表より優先）。詳細: docs/database.md 3.20';

CREATE INDEX idx_stripe_payment_assignments_matter_id ON stripe_payment_assignments (matter_id);

CREATE TRIGGER update_stripe_payment_assignments_updated_at
    BEFORE UPDATE ON stripe_payment_assignments
    FOR EACH ROW EXECUTE PROCEDURE update_updated_at_column();

-- A row with a matter books under the matter's team; keep the stored team equal to it when the
-- matter's team changes, so the routing stays on the current team even after the matter is
-- deleted (matter_id -> NULL). SECURITY DEFINER: the matter owner editing the team cannot write
-- these tables under RLS.
CREATE OR REPLACE FUNCTION public.sync_stripe_routing_team()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.stripe_item_mappings SET team = NEW.team
    WHERE matter_id = NEW.id AND team IS DISTINCT FROM NEW.team;
  UPDATE public.stripe_payment_assignments SET team = NEW.team
    WHERE matter_id = NEW.id AND team IS DISTINCT FROM NEW.team;
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.sync_stripe_routing_team() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER sync_stripe_routing_team
    AFTER UPDATE OF team ON matters
    FOR EACH ROW
    WHEN (OLD.team IS DISTINCT FROM NEW.team AND NEW.team IS NOT NULL AND btrim(NEW.team) <> '')
    EXECUTE FUNCTION public.sync_stripe_routing_team();

-- RLS: teamleaders read (the statement resolves teams with these rows; no customer data here);
-- only accounting / admin write.
ALTER TABLE stripe_item_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_payment_assignments ENABLE ROW LEVEL SECURITY;

CREATE POLICY "stripe_item_mappings_select_policy" ON stripe_item_mappings
  FOR SELECT TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting') OR public.auth_user_is_teamleader());
CREATE POLICY "stripe_item_mappings_insert_policy" ON stripe_item_mappings
  FOR INSERT TO authenticated
  WITH CHECK (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "stripe_item_mappings_update_policy" ON stripe_item_mappings
  FOR UPDATE TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'))
  WITH CHECK (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "stripe_item_mappings_delete_policy" ON stripe_item_mappings
  FOR DELETE TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'));

CREATE POLICY "stripe_payment_assignments_select_policy" ON stripe_payment_assignments
  FOR SELECT TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting') OR public.auth_user_is_teamleader());
CREATE POLICY "stripe_payment_assignments_insert_policy" ON stripe_payment_assignments
  FOR INSERT TO authenticated
  WITH CHECK (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "stripe_payment_assignments_update_policy" ON stripe_payment_assignments
  FOR UPDATE TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'))
  WITH CHECK (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "stripe_payment_assignments_delete_policy" ON stripe_payment_assignments
  FOR DELETE TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE stripe_item_mappings, stripe_payment_assignments
  TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE stripe_item_mappings, stripe_payment_assignments
  TO service_role;
REVOKE ALL ON TABLE stripe_item_mappings, stripe_payment_assignments FROM anon;

-- ===== Statement source =====
-- Payments paid in [p_start, p_end) or with a refund created in that range. SECURITY DEFINER because
-- teamleaders cannot read stripe_payments (customer names stay accounting / admin only); returns
-- amounts, item ids / names and refunds only. Other roles get no rows (like RLS), so callers that
-- are not allowed to see the statement do not fail.
CREATE OR REPLACE FUNCTION public.get_stripe_pl_payments(
  p_start timestamptz,
  p_end timestamptz
)
RETURNS TABLE (
  id bigint,
  paid_at timestamptz,
  amount bigint,
  fee bigint,
  items jsonb,
  refunds jsonb
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    p.id,
    p.paid_at,
    p.amount,
    p.fee,
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'line_no', i.line_no, 'product_id', i.product_id, 'price_id', i.price_id,
        'name', i.name, 'amount', i.amount) ORDER BY i.line_no)
      FROM public.stripe_payment_items i WHERE i.payment_id = p.id
    ), '[]'::jsonb),
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', r.id, 'amount', r.amount, 'status', r.status, 'refunded_at', r.refunded_at)
        ORDER BY r.refunded_at, r.id)
      FROM public.stripe_refunds r WHERE r.payment_id = p.id
    ), '[]'::jsonb)
  FROM public.stripe_payments p
  WHERE (public.auth_user_class() IN ('admin', 'accounting') OR public.auth_user_is_teamleader())
    AND (
      (p.paid_at >= p_start AND p.paid_at < p_end)
      OR EXISTS (
        SELECT 1 FROM public.stripe_refunds r
        WHERE r.payment_id = p.id AND r.refunded_at >= p_start AND r.refunded_at < p_end
      )
    )
$$;

COMMENT ON FUNCTION public.get_stripe_pl_payments(timestamptz, timestamptz) IS
  '損益計算書用の Stripe 決済（期間内に決済または返金があったもの）。顧客情報を返さず、チームリーダーも呼べる（stripe_payments は読めないため SECURITY DEFINER）。詳細: docs/database.md 5.19';

REVOKE ALL ON FUNCTION public.get_stripe_pl_payments(timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_stripe_pl_payments(timestamptz, timestamptz) TO authenticated;

CREATE INDEX idx_stripe_refunds_refunded_at ON stripe_refunds (refunded_at);

-- ===== Closing lines: Stripe line types =====
-- stripe_sale (+, revenue), stripe_refund (-, revenue), stripe_fee (+, admin cost). source_id is
-- stripe_payments.id; category is always 'Stripe' (diffs add the matter id to it when comparing).
ALTER TABLE profit_loss_closing_lines
  DROP CONSTRAINT profit_loss_closing_lines_source_type_check,
  DROP CONSTRAINT profit_loss_closing_lines_fields_check;

ALTER TABLE profit_loss_closing_lines
  ADD CONSTRAINT profit_loss_closing_lines_source_type_check CHECK (source_type IN (
    'business', 'cost', 'recurring_cost', 'extra_entry', 'stripe_sale', 'stripe_refund', 'stripe_fee'
  )),
  ADD CONSTRAINT profit_loss_closing_lines_fields_check CHECK (
    (source_type IN ('business', 'cost')
      AND matter_id IS NOT NULL AND matter_user_id IS NOT NULL
      AND matter_title IS NOT NULL
      AND category IS NOT NULL AND team IS NOT NULL
      AND (source_type = 'business' OR item IS NOT NULL)
      AND source_amount IS NOT NULL AND adjustment_amount IS NOT NULL
      AND actual_amount IS NOT NULL) OR
    (source_type = 'recurring_cost'
      AND item IS NOT NULL AND payment_cycle IS NOT NULL
      AND source_amount IS NOT NULL AND adjustment_amount IS NOT NULL
      AND actual_amount IS NOT NULL) OR
    (source_type = 'extra_entry'
      AND entry_type IN ('income', 'expense') AND category IS NOT NULL) OR
    (source_type IN ('stripe_sale', 'stripe_refund', 'stripe_fee')
      AND category IS NOT NULL AND team IS NOT NULL AND actual_amount IS NOT NULL
      AND (source_type <> 'stripe_fee' OR item IS NOT NULL)
      AND (matter_id IS NULL) = (matter_title IS NULL))
  );

ALTER TABLE profit_loss_closing_dismissals
  DROP CONSTRAINT profit_loss_closing_dismissals_source_type_check;
ALTER TABLE profit_loss_closing_dismissals
  ADD CONSTRAINT profit_loss_closing_dismissals_source_type_check CHECK (source_type IN (
    'business', 'cost', 'stripe_sale', 'stripe_refund', 'stripe_fee'
  ));

-- Same body as migration 28 except the accepted source types.
CREATE OR REPLACE FUNCTION public.apply_profit_loss_closing_diffs(
  p_target_month date,
  p_upsert_lines jsonb,
  p_delete_keys jsonb
)
RETURNS TABLE (applied_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_closing_id bigint;
  v_profile_id bigint;
  v_profile_name text;
  v_upserted integer;
  v_deleted integer;
BEGIN
  IF public.auth_user_class() IS NULL
     OR public.auth_user_class() NOT IN ('admin', 'accounting') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT p.id, p.name INTO v_profile_id, v_profile_name
  FROM public.profiles p WHERE p.user_id = auth.uid();
  IF v_profile_id IS NULL THEN
    RAISE EXCEPTION 'プロフィールが見つかりません';
  END IF;

  SELECT c.id INTO v_closing_id FROM public.profit_loss_closings c
  WHERE c.target_month = p_target_month
  FOR UPDATE;
  IF v_closing_id IS NULL THEN
    RAISE EXCEPTION 'NOT_CLOSED';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_upsert_lines) AS l(source_type text)
    WHERE l.source_type NOT IN ('business', 'cost', 'stripe_sale', 'stripe_refund', 'stripe_fee')
  ) OR EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_delete_keys) AS k(source_type text)
    WHERE k.source_type NOT IN ('business', 'cost', 'stripe_sale', 'stripe_refund', 'stripe_fee')
  ) THEN
    RAISE EXCEPTION '反映の対象は案件の売上・費用と Stripe 決済の明細のみです';
  END IF;

  INSERT INTO public.profit_loss_closing_lines
    (closing_id, source_type, source_id, matter_id, matter_user_id, matter_title, name, category,
     item, team, entry_type, entry_date, payment_cycle, source_amount,
     adjustment_amount, actual_amount, adjustment_reason, billing_amount,
     expense_amount)
  SELECT
    v_closing_id, l.source_type, l.source_id, l.matter_id, l.matter_user_id, l.matter_title, l.name,
    l.category, l.item, l.team, l.entry_type, l.entry_date, l.payment_cycle,
    l.source_amount, l.adjustment_amount, l.actual_amount, l.adjustment_reason,
    l.billing_amount, l.expense_amount
  FROM jsonb_to_recordset(p_upsert_lines) AS l(
    source_type text, source_id bigint, matter_id bigint, matter_user_id bigint, matter_title text,
    name text, category text, item text, team text, entry_type text,
    entry_date date, payment_cycle text, source_amount numeric,
    adjustment_amount numeric, actual_amount numeric, adjustment_reason text,
    billing_amount numeric, expense_amount numeric
  )
  ON CONFLICT (closing_id, source_type, source_id) DO UPDATE SET
    matter_id = EXCLUDED.matter_id,
    matter_user_id = EXCLUDED.matter_user_id,
    matter_title = EXCLUDED.matter_title,
    name = EXCLUDED.name,
    category = EXCLUDED.category,
    item = EXCLUDED.item,
    team = EXCLUDED.team,
    source_amount = EXCLUDED.source_amount,
    adjustment_amount = EXCLUDED.adjustment_amount,
    actual_amount = EXCLUDED.actual_amount,
    adjustment_reason = EXCLUDED.adjustment_reason;
  GET DIAGNOSTICS v_upserted = ROW_COUNT;

  DELETE FROM public.profit_loss_closing_lines AS cl
  USING jsonb_to_recordset(p_delete_keys) AS k(source_type text, source_id bigint)
  WHERE cl.closing_id = v_closing_id
    AND cl.source_type = k.source_type
    AND cl.source_id = k.source_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  DELETE FROM public.profit_loss_closing_dismissals AS d
  USING (
    SELECT l.source_type, l.source_id
    FROM jsonb_to_recordset(p_upsert_lines) AS l(source_type text, source_id bigint)
    UNION ALL
    SELECT k.source_type, k.source_id
    FROM jsonb_to_recordset(p_delete_keys) AS k(source_type text, source_id bigint)
  ) AS keys
  WHERE d.closing_id = v_closing_id
    AND d.source_type = keys.source_type
    AND d.source_id = keys.source_id;

  UPDATE public.profit_loss_closings
  SET refreshed_by = v_profile_id,
      refreshed_by_name = v_profile_name,
      refreshed_at = now()
  WHERE profit_loss_closings.id = v_closing_id;

  RETURN QUERY SELECT v_upserted + v_deleted;
END;
$$;

COMMENT ON FUNCTION public.apply_profit_loss_closing_diffs(date, jsonb, jsonb) IS
  '確定後の変更の反映（案件の売上・費用と Stripe 決済の明細）。選択された明細だけ確定明細を最新の値に置き換え（upsert / delete）、該当する見送り記録を削除し、反映者・反映日時を記録する（確定者・確定日時は保持）。値はサーバ側でライブ集計し直したものを渡す。SECURITY DEFINER で関数内で経理担当者・管理者かを判定する（テーブルへの直接の書き込み権限は付与しない）。詳細: docs/database.md 5.15';

REVOKE EXECUTE ON FUNCTION public.apply_profit_loss_closing_diffs(date, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_profit_loss_closing_diffs(date, jsonb, jsonb) TO authenticated;
