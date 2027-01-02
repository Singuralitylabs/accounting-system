-- Links statement lines to the recurring cost payment they belong to (docs/database.md 3.21, 5.20).
-- The P&L already holds the recurring cost (computed from the master), so a link adds nothing to it.
-- Only when asked, the month's actual amount is set to the line through save_profit_loss_adjustment.

ALTER TABLE statement_items
  -- Deleting the recurring cost puts the line back in the inbox, like extra_entry_id.
  ADD COLUMN recurring_cost_id bigint REFERENCES recurring_costs (id) ON DELETE SET NULL,
  -- The payment month the line settles (first of the month); may differ from the month of item_date.
  ADD COLUMN recurring_month date,
  ADD CONSTRAINT statement_items_recurring_month_check
    CHECK ((recurring_cost_id IS NULL) = (recurring_month IS NULL)
      AND (recurring_month IS NULL OR extract(day FROM recurring_month) = 1)),
  -- Refunds and income do not settle a recurring cost.
  ADD CONSTRAINT statement_items_recurring_payment_check
    CHECK (recurring_cost_id IS NULL OR (entry_type = 'expense' AND amount > 0)),
  DROP CONSTRAINT statement_items_state_check,
  ADD CONSTRAINT statement_items_state_check
    CHECK (num_nonnulls(extra_entry_id, recurring_cost_id, excluded_at) <= 1),
  -- A second line for the same month is a possible double payment.
  ADD CONSTRAINT statement_items_recurring_key UNIQUE (recurring_cost_id, recurring_month);

COMMENT ON TABLE statement_items IS '取り込んだ明細（取り込み箱）。extra_entry_id あり = 登録済み、recurring_cost_id あり = 定期費用に結び付け済み、excluded_at あり = 対象外、どれもなし = 未処理。詳細: docs/database.md 3.21';

GRANT UPDATE (recurring_cost_id, recurring_month) ON TABLE statement_items TO authenticated;

-- ON DELETE SET NULL can only clear the foreign key column.
CREATE OR REPLACE FUNCTION public.clear_statement_recurring_month()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.recurring_cost_id IS NULL THEN
    NEW.recurring_month := NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.clear_statement_recurring_month() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER clear_statement_recurring_month
    BEFORE UPDATE OF recurring_cost_id ON statement_items
    FOR EACH ROW EXECUTE FUNCTION public.clear_statement_recurring_month();

-- Undoing an import must not drop a linked line either.
CREATE OR REPLACE FUNCTION public.guard_registered_statement_item()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.extra_entry_id IS NOT NULL OR OLD.recurring_cost_id IS NOT NULL THEN
    RAISE EXCEPTION 'STATEMENT_ITEM_REGISTERED';
  END IF;
  RETURN OLD;
END;
$$;

-- Same as migration 50 except that a linked line is no longer pending.
CREATE OR REPLACE FUNCTION public.register_statement_items(p_items jsonb)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_item record;
  v_entry_id bigint;
  v_count integer := 0;
BEGIN
  FOR v_item IN
    SELECT i.*
    FROM jsonb_to_recordset(p_items) AS i(
      item_id bigint, tax_rate smallint, entry_type text, category text, entry_date date,
      description text, billing_target text, manager_id bigint, team text,
      billing_amount numeric, expense_amount numeric, payment_method text
    )
    -- Same lock order for concurrent calls.
    ORDER BY i.item_id
  LOOP
    PERFORM 1 FROM public.statement_items s
    WHERE s.id = v_item.item_id
      AND s.extra_entry_id IS NULL
      AND s.recurring_cost_id IS NULL
      AND s.excluded_at IS NULL
      AND s.entry_type = v_item.entry_type
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_APPLIED';
    END IF;

    INSERT INTO public.extra_entries
      (entry_type, category, entry_date, description, billing_target, manager_id, team,
       billing_amount, expense_amount, payment_method)
    VALUES
      (v_item.entry_type, v_item.category, v_item.entry_date, v_item.description,
       v_item.billing_target, v_item.manager_id, v_item.team, v_item.billing_amount,
       v_item.expense_amount, v_item.payment_method)
    RETURNING id INTO v_entry_id;

    UPDATE public.statement_items s
    SET extra_entry_id = v_entry_id, tax_rate = v_item.tax_rate
    WHERE s.id = v_item.item_id;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

-- Approves the selected lines, all or nothing: p_entries become extra entries
-- (register_statement_items), p_links settle a recurring cost.
-- p_links: [{item_id, tax_rate, recurring_cost_id, recurring_month, actual_amount, reason}].
-- actual_amount (tax excluded) sets that month's actual amount; null leaves the P&L as it is, which is
-- why a link is allowed in a closed month and an actual amount is not (MONTH_CLOSED).
-- NOT_PAYMENT_MONTH: the recurring cost is not charged in that month (it was changed or deleted after the
-- screen was opened), so an actual amount would have nothing to correct.
CREATE OR REPLACE FUNCTION public.approve_statement_items(p_entries jsonb, p_links jsonb)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_link record;
  v_count integer;
BEGIN
  -- One lock order over both lists for concurrent calls.
  PERFORM 1 FROM public.statement_items s
  WHERE s.id IN (
    SELECT (e.value->>'item_id')::bigint FROM jsonb_array_elements(p_entries || p_links) e)
  ORDER BY s.id
  FOR UPDATE;

  v_count := public.register_statement_items(p_entries);

  FOR v_link IN
    SELECT l.*
    FROM jsonb_to_recordset(p_links) AS l(
      item_id bigint, tax_rate smallint, recurring_cost_id bigint, recurring_month date,
      actual_amount numeric, reason text
    )
    ORDER BY l.recurring_cost_id, l.recurring_month
  LOOP
    -- Same rule as isRecurringCostChargedInMonth. Locked so the master cannot change before the commit.
    PERFORM 1 FROM public.recurring_costs c
    WHERE c.id = v_link.recurring_cost_id
      AND date_trunc('month', c.start_month) <= v_link.recurring_month
      AND (c.end_month IS NULL OR v_link.recurring_month <= c.end_month)
      AND ((extract(year FROM v_link.recurring_month) - extract(year FROM c.start_month)) * 12
        + extract(month FROM v_link.recurring_month) - extract(month FROM c.start_month))::integer
        % CASE c.payment_cycle WHEN 'quarterly' THEN 3 WHEN 'yearly' THEN 12 ELSE 1 END = 0
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_PAYMENT_MONTH';
    END IF;

    UPDATE public.statement_items s
    SET recurring_cost_id = v_link.recurring_cost_id,
      recurring_month = v_link.recurring_month,
      tax_rate = v_link.tax_rate
    WHERE s.id = v_link.item_id
      AND s.extra_entry_id IS NULL
      AND s.recurring_cost_id IS NULL
      AND s.excluded_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_APPLIED';
    END IF;

    IF v_link.actual_amount IS NOT NULL THEN
      PERFORM public.save_profit_loss_adjustment(
        NULL, NULL, v_link.recurring_cost_id, v_link.recurring_month, v_link.actual_amount,
        v_link.reason);
    END IF;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

COMMENT ON FUNCTION public.approve_statement_items(jsonb, jsonb) IS
  '取り込み箱の明細の承認。経理追加収支への登録と定期費用への結び付け（指定時は実績額の修正も）を 1 トランザクションで行う。SECURITY INVOKER で各テーブルの RLS と確定済みの月のロックが適用される。詳細: docs/database.md 5.20';

REVOKE EXECUTE ON FUNCTION public.approve_statement_items(jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.approve_statement_items(jsonb, jsonb) TO authenticated;
