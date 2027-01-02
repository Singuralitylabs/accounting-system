-- pgTAP tests for linking statement lines to recurring costs (migration 52): approval together with
-- entry registration, actual amounts, closed months, undo and deletion of the recurring cost.
-- Run: supabase test db (local Supabase running; docs/testing.md 3.8)
BEGIN;
SELECT plan(26);

INSERT INTO auth.users (id, email) VALUES
  ('11111111-1111-1111-1111-111111111111', 'acc@example.com'),
  ('22222222-2222-2222-2222-222222222222', 'tl@example.com');
INSERT INTO public.profiles (user_id, email, name, class, team) VALUES
  ('11111111-1111-1111-1111-111111111111', 'acc@example.com', '経理', 'accounting', NULL),
  ('22222222-2222-2222-2222-222222222222', 'tl@example.com', 'リーダー', 'public', 'Aチーム');
UPDATE public.profiles SET is_teamleader = true WHERE email = 'tl@example.com';
DELETE FROM public.recurring_costs;
INSERT INTO public.recurring_costs (name, item, price, start_month) VALUES
  ('家賃テスト', '家賃', 150000, '2026-01-01');

CREATE FUNCTION pg_temp.item(p_payee text) RETURNS bigint LANGUAGE sql AS $$
  SELECT id FROM public.statement_items WHERE payee = p_payee
$$;
-- Builds the p_links argument for the line of a payee.
CREATE FUNCTION pg_temp.link(p_payee text, p_month date, p_actual numeric DEFAULT NULL)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(jsonb_build_object(
    'item_id', pg_temp.item(p_payee), 'tax_rate', 10,
    'recurring_cost_id', (SELECT id FROM public.recurring_costs WHERE name = '家賃テスト'),
    'recurring_month', p_month, 'actual_amount', p_actual, 'reason', '明細に合わせて修正'))
$$;
CREATE FUNCTION pg_temp.entry(p_payee text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(jsonb_build_object(
    'item_id', pg_temp.item(p_payee), 'tax_rate', 10, 'entry_type', 'expense',
    'category', '消耗品費', 'entry_date', '2026-11-10', 'description', p_payee,
    'manager_id', (SELECT id FROM public.profiles WHERE email = 'acc@example.com'),
    'expense_amount', 1000, 'payment_method', 'クレジットカード'))
$$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);
INSERT INTO public.statement_sources (name, kind, mapping, payment_method)
  VALUES ('口座A', 'bank', '{"dateColumn":0}', '銀行振込');
SELECT is((SELECT inserted_count FROM public.import_statement_items(
  (SELECT id FROM public.statement_sources WHERE name = '口座A'), 'a.csv',
  '[{"entry_type":"expense","item_date":"2026-10-31","payee":"十月","amount":165000},
    {"entry_type":"expense","item_date":"2026-11-30","payee":"十一月","amount":170500},
    {"entry_type":"expense","item_date":"2026-11-30","payee":"十一月の二件目","amount":165000},
    {"entry_type":"expense","item_date":"2026-11-10","payee":"文具","amount":1100},
    {"entry_type":"expense","item_date":"2026-11-12","payee":"返金","amount":-165000},
    {"entry_type":"income","item_date":"2026-11-12","payee":"入金","amount":165000}]')), 6,
  '明細を取り込む');

-- ===== approve =====
SELECT is(public.approve_statement_items(pg_temp.entry('文具'), pg_temp.link('十月', '2026-10-01')), 2,
  '経理追加収支への登録と定期費用への結び付けを一度に承認できる');
SELECT results_eq(
  $$SELECT c.name, s.recurring_month, s.tax_rate::int FROM public.statement_items s
    JOIN public.recurring_costs c ON c.id = s.recurring_cost_id$$,
  $$VALUES ('家賃テスト', DATE '2026-10-01', 10)$$, '定期費用と対象月が明細に残る');
SELECT is((SELECT count(*) FROM public.extra_entries)::int, 1,
  '結び付けた明細は経理追加収支を作らない');
SELECT is((SELECT count(*) FROM public.profit_loss_adjustments)::int, 0,
  '実績額を指定しなければ損益は変わらない');
SELECT throws_ok(
  $$SELECT public.approve_statement_items('[]', pg_temp.link('十月', '2026-12-01'))$$,
  'P0001', 'NOT_APPLIED', '結び付け済みの明細は、もう一度結び付けられない');
SELECT throws_ok(
  $$SELECT public.approve_statement_items(pg_temp.entry('十月'), '[]')$$,
  'P0001', 'NOT_APPLIED', '結び付け済みの明細は経理追加収支に登録できない');
SELECT throws_ok(
  $$UPDATE public.statement_items SET excluded_at = now() WHERE payee = '十月'$$,
  '23514', NULL, '結び付け済みの明細は対象外にできない');

SELECT lives_ok(
  $$SELECT public.approve_statement_items('[]', pg_temp.link('十一月', '2026-11-01', 155000))$$,
  '実績額を明細に合わせて結び付けられる');
SELECT results_eq(
  $$SELECT target_month, adjustment_amount::int, reason FROM public.profit_loss_adjustments$$,
  $$VALUES (DATE '2026-11-01', 5000, '明細に合わせて修正')$$,
  'その月だけ実績額が修正される');
SELECT throws_ok(
  $$SELECT public.approve_statement_items('[]', pg_temp.link('十一月の二件目', '2026-11-01'))$$,
  '23505', NULL, '同じ定期費用の同じ月に 2 件目は結び付けられない');
SELECT throws_ok(
  $$SELECT public.approve_statement_items('[]', pg_temp.link('返金', '2026-12-01'))$$,
  '23514', NULL, '返金の明細は結び付けられない');
SELECT throws_ok(
  $$SELECT public.approve_statement_items('[]', pg_temp.link('入金', '2026-12-01'))$$,
  '23514', NULL, '収入の明細は結び付けられない');

SELECT throws_ok(
  $$SELECT public.approve_statement_items('[]', pg_temp.link('十一月の二件目', '2025-12-01'))$$,
  'P0001', 'NOT_PAYMENT_MONTH', '適用開始月より前の月には結び付けられない');
UPDATE public.recurring_costs SET payment_cycle = 'quarterly' WHERE name = '家賃テスト';
SELECT throws_ok(
  $$SELECT public.approve_statement_items('[]', pg_temp.link('十一月の二件目', '2026-12-01'))$$,
  'P0001', 'NOT_PAYMENT_MONTH', '支払月でない月には結び付けられない');
UPDATE public.recurring_costs SET payment_cycle = 'monthly' WHERE name = '家賃テスト';

-- ===== closed month =====
SELECT lives_ok($$SELECT public.save_profit_loss_closing('2026-12-01', '[]'::jsonb)$$, '12 月を確定する');
SELECT throws_like(
  $$SELECT public.approve_statement_items('[]', pg_temp.link('十一月の二件目', '2026-12-01', 155000))$$,
  '%MONTH_CLOSED%', '確定済みの月の実績額は変えられない');
SELECT is((SELECT recurring_cost_id FROM public.statement_items WHERE payee = '十一月の二件目'), NULL,
  '実績額を変えられなければ、結び付けも残らない');
SELECT lives_ok(
  $$SELECT public.approve_statement_items('[]', pg_temp.link('十一月の二件目', '2026-12-01'))$$,
  '金額を変えなければ、確定済みの月にも結び付けられる');

-- ===== undo =====
SELECT throws_ok(
  $$DELETE FROM public.statement_imports WHERE file_name = 'a.csv'$$,
  'P0001', 'STATEMENT_ITEM_REGISTERED', '結び付け済みの明細がある取り込みは取り消せない');
SELECT lives_ok(
  $$UPDATE public.statement_items SET recurring_cost_id = NULL WHERE payee = '十一月'$$,
  '結び付けを取り消せる');
SELECT results_eq(
  $$SELECT recurring_month, (SELECT count(*)::int FROM public.profit_loss_adjustments)
    FROM public.statement_items WHERE payee = '十一月'$$,
  $$VALUES (NULL::date, 1)$$, '取り消すと対象月も消え、実績額の修正は残る');

-- ===== teamleader / anon =====
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);
SELECT throws_ok(
  $$SELECT public.approve_statement_items('[]',
      '[{"item_id":1,"tax_rate":10,"recurring_cost_id":1,"recurring_month":"2026-10-01"}]')$$,
  'P0001', NULL, 'チームリーダーは結び付けられない');

RESET ROLE;
SELECT ok(
  NOT has_function_privilege('anon', 'public.approve_statement_items(jsonb, jsonb)', 'EXECUTE'),
  'anon は承認の関数を実行できない');
SELECT lives_ok($$DELETE FROM public.recurring_costs WHERE name = '家賃テスト'$$,
  '結び付けた定期費用を削除できる');
SELECT is(
  (SELECT count(*) FROM public.statement_items
    WHERE recurring_cost_id IS NULL AND recurring_month IS NULL AND payee IN ('十月', '十一月の二件目'))::int, 2,
  '定期費用を削除すると、明細は取り込み箱に戻る');

SELECT * FROM finish();
ROLLBACK;
