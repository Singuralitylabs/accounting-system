-- One expense item list: expense extra entries use the `item` options shared by recurring costs,
-- matter costs and budget declarations, so the P&L can total admin costs per item
-- (docs/specification.md 4.16.2, docs/database.md 3.5).
--
-- The `extra_expense_category` type and its options stay in place but are no longer read: the app
-- version that is still running between this migration and its deploy needs them.

DO $$
DECLARE
  v_item_type    uuid := (SELECT id FROM public.select_option_types WHERE name = 'item');
  v_expense_type uuid := (SELECT id FROM public.select_option_types WHERE name = 'extra_expense_category');
  v_last         integer;
BEGIN
  SELECT coalesce(max(display_order), 0) INTO v_last
  FROM public.select_options WHERE type_id = v_item_type;

  -- Values an administrator added to the expense categories are carried over too. Options that exist
  -- but were deactivated become selectable again, since expense entries need them.
  INSERT INTO public.select_options (type_id, value, display_order)
  SELECT v_item_type, added.value, v_last + row_number() OVER (ORDER BY min(added.position))
  FROM (
    SELECT value, position
    FROM unnest(ARRAY['家賃', '通信費', '交通費', '会議費', '消耗品費', '支払手数料', '税金・保険料', 'その他'])
      WITH ORDINALITY AS listed(value, position)
    UNION ALL
    SELECT value, 1000 + coalesce(display_order, 0)
    FROM public.select_options
    WHERE type_id = v_expense_type AND is_active AND value <> 'その他経費'
  ) AS added
  GROUP BY added.value
  ON CONFLICT (type_id, value) DO UPDATE SET is_active = true
    WHERE select_options.is_active IS DISTINCT FROM true;

  -- "Other" stays at the end of the list.
  UPDATE public.select_options
  SET display_order = (
    SELECT max(display_order) + 1 FROM public.select_options WHERE type_id = v_item_type)
  WHERE type_id = v_item_type AND value = 'その他';
END;
$$;

-- Entries of closed months are locked and keep matching the name saved in the closing lines; the app
-- totals the old name as the current one if the month is reopened.
UPDATE public.extra_entries
SET category = 'その他'
WHERE entry_type = 'expense'
  AND category = 'その他経費'
  AND NOT private.is_pl_month_closed(entry_date);
