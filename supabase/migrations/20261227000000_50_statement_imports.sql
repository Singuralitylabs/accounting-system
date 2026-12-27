-- Card / bank statement import and the inbox of P&L entry candidates (docs/database.md 3.21, 5.20).
--
--   - statement_sources: one row per card / bank account, with the CSV column mapping saved on the
--     first import and reused afterwards.
--   - statement_imports: one row per imported file, so a wrong import can be undone as a unit.
--   - statement_items: the statement lines. A line never reaches the P&L by itself; approving it
--     creates an extra_entries row (register_statement_items) and links the two.
-- Reading the CSV, suggestions and double-booking checks are TypeScript (app/utils/statement*.ts).

CREATE TABLE statement_sources (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name           text NOT NULL UNIQUE CHECK (btrim(name) <> ''),
  kind           text NOT NULL CHECK (kind IN ('card', 'bank')),
  -- Column mapping (StatementMapping in app/utils/statementCsv.ts).
  mapping        jsonb NOT NULL CHECK (jsonb_typeof(mapping) = 'object'),
  -- Payment method preset for expenses of this source (a select_options value).
  payment_method text NOT NULL CHECK (btrim(payment_method) <> ''),
  inserted_at    timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE statement_sources IS '明細の取り込み元（カード・銀行口座）と CSV の列の対応。詳細: docs/database.md 3.21';

CREATE TRIGGER update_statement_sources_updated_at
    BEFORE UPDATE ON statement_sources
    FOR EACH ROW EXECUTE PROCEDURE update_updated_at_column();

CREATE TABLE statement_imports (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_id        bigint NOT NULL REFERENCES statement_sources (id),
  file_name        text NOT NULL,
  -- Name at import time, like profit_loss_closings.closed_by_name.
  imported_by_name text NOT NULL,
  inserted_count   integer NOT NULL DEFAULT 0,
  skipped_count    integer NOT NULL DEFAULT 0,
  inserted_at      timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE statement_imports IS '明細 CSV の取り込み 1 回分。削除すると、その回の明細も消える（登録済みの明細があれば削除できない）';

CREATE INDEX idx_statement_imports_source_id ON statement_imports (source_id);

CREATE TABLE statement_items (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  import_id      bigint NOT NULL REFERENCES statement_imports (id) ON DELETE CASCADE,
  source_id      bigint NOT NULL REFERENCES statement_sources (id),
  entry_type     text NOT NULL CHECK (entry_type IN ('income', 'expense')),
  item_date      date NOT NULL,
  payee          text NOT NULL,
  -- As printed on the statement: tax included. Negative = refund / cancellation.
  amount         bigint NOT NULL CHECK (amount <> 0),
  -- 1, 2, ... for identical lines (same source, date, payee, type, amount) in one file, so two real
  -- purchases stay two lines while importing the same file again adds nothing.
  occurrence     integer NOT NULL CHECK (occurrence > 0),
  -- State is derived: extra_entry_id set = registered, excluded_at set = excluded, else pending.
  -- Deleting the entry therefore puts the line back in the inbox.
  extra_entry_id bigint UNIQUE REFERENCES extra_entries (id) ON DELETE SET NULL,
  -- Tax rate used when registering; reused as the suggestion for the same payee.
  tax_rate       smallint CHECK (tax_rate IN (0, 8, 10)),
  excluded_at    timestamptz,
  inserted_at    timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT statement_items_state_check CHECK (extra_entry_id IS NULL OR excluded_at IS NULL),
  CONSTRAINT statement_items_line_key
    UNIQUE (source_id, item_date, payee, entry_type, amount, occurrence)
);

COMMENT ON TABLE statement_items IS '取り込んだ明細（取り込み箱）。extra_entry_id あり = 登録済み、excluded_at あり = 対象外、どちらもなし = 未処理。詳細: docs/database.md 3.21';

CREATE INDEX idx_statement_items_import_id ON statement_items (import_id);

CREATE TRIGGER update_statement_items_updated_at
    BEFORE UPDATE ON statement_items
    FOR EACH ROW EXECUTE PROCEDURE update_updated_at_column();

-- Undoing an import must not drop a line whose entry is in the P&L. A row trigger (not an RLS
-- condition on the import) because it re-reads the row after waiting for a concurrent registration.
CREATE OR REPLACE FUNCTION public.guard_registered_statement_item()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.extra_entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'STATEMENT_ITEM_REGISTERED';
  END IF;
  RETURN OLD;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.guard_registered_statement_item() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER guard_registered_statement_item
    BEFORE DELETE ON statement_items
    FOR EACH ROW EXECUTE FUNCTION public.guard_registered_statement_item();

-- A line keeps its entry for as long as that entry exists. Unlinking it would let the line be registered
-- again and its import be undone. The foreign key's SET NULL passes: the entry is already gone by then.
CREATE OR REPLACE FUNCTION public.guard_statement_item_link()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.extra_entry_id IS DISTINCT FROM NEW.extra_entry_id
     AND EXISTS (SELECT 1 FROM public.extra_entries e WHERE e.id = OLD.extra_entry_id) THEN
    RAISE EXCEPTION 'STATEMENT_ITEM_REGISTERED';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.guard_statement_item_link() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER guard_statement_item_link
    BEFORE UPDATE OF extra_entry_id ON statement_items
    FOR EACH ROW EXECUTE FUNCTION public.guard_statement_item_link();

-- ===== RLS: accounting / admin only (statements show payees; teamleaders see the P&L result) =====
ALTER TABLE statement_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE statement_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE statement_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY "statement_sources_all_policy" ON statement_sources
  FOR ALL TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'))
  WITH CHECK (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "statement_imports_all_policy" ON statement_imports
  FOR ALL TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'))
  WITH CHECK (public.auth_user_class() IN ('admin', 'accounting'));
CREATE POLICY "statement_items_all_policy" ON statement_items
  FOR ALL TO authenticated
  USING (public.auth_user_class() IN ('admin', 'accounting'))
  WITH CHECK (public.auth_user_class() IN ('admin', 'accounting'));

REVOKE ALL ON TABLE statement_sources, statement_imports, statement_items FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE statement_sources TO authenticated;
-- Lines enter only through import_statement_items and leave only with their import. The statement
-- facts (date, payee, amount) are not updatable: they are the evidence behind the entry.
GRANT SELECT, DELETE ON TABLE statement_imports TO authenticated;
GRANT SELECT ON TABLE statement_items TO authenticated;
GRANT UPDATE (extra_entry_id, tax_rate, excluded_at) ON TABLE statement_items TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE statement_sources, statement_imports, statement_items
  TO service_role;

-- ===== Import =====
-- Adds the lines not imported yet. p_items: [{entry_type, item_date, payee, amount}] in file order.
-- Returns no import_id when every line was already imported. skipped_lines holds the 1-based positions
-- of the lines left out, so the user can spot a real second payment. SECURITY DEFINER so the importer's name
-- and the line numbering cannot be supplied by the caller (no INSERT grant on these tables).
CREATE OR REPLACE FUNCTION public.import_statement_items(
  p_source_id bigint,
  p_file_name text,
  p_items jsonb
)
RETURNS TABLE (
  import_id bigint, inserted_count integer, skipped_count integer, skipped_lines integer[])
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_name text;
  v_import_id bigint;
  v_inserted integer;
  v_skipped integer[];
BEGIN
  IF public.auth_user_class() IS NULL
     OR public.auth_user_class() NOT IN ('admin', 'accounting') THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  SELECT p.name INTO v_name FROM public.profiles p WHERE p.user_id = auth.uid();

  INSERT INTO public.statement_imports (source_id, file_name, imported_by_name)
  VALUES (p_source_id, p_file_name, v_name)
  RETURNING id INTO v_import_id;

  WITH lines AS (
    SELECT e.value->>'entry_type' AS entry_type, (e.value->>'item_date')::date AS item_date,
      e.value->>'payee' AS payee, (e.value->>'amount')::bigint AS amount, e.line_no
    FROM jsonb_array_elements(p_items) WITH ORDINALITY AS e(value, line_no)
  ), numbered AS (
    SELECT l.*, row_number() OVER (
      PARTITION BY l.entry_type, l.item_date, l.payee, l.amount ORDER BY l.line_no) AS occurrence
    FROM lines l
  ), inserted AS (
    INSERT INTO public.statement_items AS s
      (import_id, source_id, entry_type, item_date, payee, amount, occurrence)
    SELECT v_import_id, p_source_id, n.entry_type, n.item_date, n.payee, n.amount, n.occurrence
    FROM numbered n
    ORDER BY n.line_no
    ON CONFLICT ON CONSTRAINT statement_items_line_key DO NOTHING
    RETURNING s.entry_type, s.item_date, s.payee, s.amount, s.occurrence
  )
  SELECT count(i.occurrence)::integer,
    COALESCE(array_agg(n.line_no::integer ORDER BY n.line_no) FILTER (WHERE i.occurrence IS NULL), '{}')
  INTO v_inserted, v_skipped
  FROM numbered n
  LEFT JOIN inserted i
    ON i.entry_type = n.entry_type AND i.item_date = n.item_date AND i.payee = n.payee
    AND i.amount = n.amount AND i.occurrence = n.occurrence;

  IF v_inserted = 0 THEN
    DELETE FROM public.statement_imports s WHERE s.id = v_import_id;
    RETURN QUERY SELECT NULL::bigint, 0, cardinality(v_skipped), v_skipped;
    RETURN;
  END IF;

  UPDATE public.statement_imports s
  SET inserted_count = v_inserted, skipped_count = cardinality(v_skipped)
  WHERE s.id = v_import_id;
  RETURN QUERY SELECT v_import_id, v_inserted, cardinality(v_skipped), v_skipped;
END;
$$;

COMMENT ON FUNCTION public.import_statement_items(bigint, text, jsonb) IS
  '明細 CSV の取り込み。取り込み済みの明細は除いて追加し、追加した件数・除いた件数・除いた行の位置を返す。詳細: docs/database.md 5.20';

REVOKE EXECUTE ON FUNCTION public.import_statement_items(bigint, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.import_statement_items(bigint, text, jsonb) TO authenticated;

-- ===== Approval =====
-- Creates one extra_entries row per line and links it, all or nothing. SECURITY INVOKER: the RLS of
-- extra_entries (accounting / admin, closed months) applies as for manual entry.
-- NOT_APPLIED when a line is no longer pending: someone else registered, excluded or removed it.
-- p_items: extra_entries columns plus item_id and tax_rate.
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

COMMENT ON FUNCTION public.register_statement_items(jsonb) IS
  '取り込み箱の明細を経理追加収支に登録し、明細と結び付ける（1 トランザクション）。SECURITY INVOKER で extra_entries の RLS と確定済みの月のロックが適用される。詳細: docs/database.md 5.20';

REVOKE EXECUTE ON FUNCTION public.register_statement_items(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_statement_items(jsonb) TO authenticated;
