-- pgTAP tests for card / bank statement import (migration 50): RLS, import dedupe, registration into
-- extra_entries, exclusion and import undo.
-- Run: supabase test db (local Supabase running; docs/testing.md 3.8)
BEGIN;
SELECT plan(34);

INSERT INTO auth.users (id, email) VALUES
  ('11111111-1111-1111-1111-111111111111', 'acc@example.com'),
  ('22222222-2222-2222-2222-222222222222', 'tl@example.com');
INSERT INTO public.profiles (user_id, email, name, class, team) VALUES
  ('11111111-1111-1111-1111-111111111111', 'acc@example.com', '経理', 'accounting', NULL),
  ('22222222-2222-2222-2222-222222222222', 'tl@example.com', 'リーダー', 'public', 'Aチーム');
UPDATE public.profiles SET is_teamleader = true WHERE email = 'tl@example.com';

-- Builds the register_statement_items argument for the lines of a payee.
CREATE FUNCTION pg_temp.payload(p_payee text, p_date date) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_agg(jsonb_build_object(
    'item_id', i.id, 'tax_rate', 10, 'entry_type', 'expense', 'category', '通信費',
    'entry_date', p_date, 'description', i.payee, 'team', 'Aチーム',
    'manager_id', (SELECT id FROM public.profiles WHERE email = 'acc@example.com'),
    'expense_amount', 900, 'payment_method', 'クレジットカード'))
  FROM public.statement_items i WHERE i.payee = p_payee
$$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

SELECT lives_ok(
  $$INSERT INTO public.statement_sources (name, kind, mapping, payment_method)
    VALUES ('カードA', 'card', '{"dateColumn":0}', 'クレジットカード')$$,
  '経理担当者は取り込み元を登録できる');
SELECT throws_ok(
  $$INSERT INTO public.statement_sources (name, kind, mapping, payment_method)
    VALUES ('カードA', 'card', '{}', 'クレジットカード')$$,
  '23505', NULL, '同じ名前の取り込み元は登録できない');

-- ===== import =====
SELECT results_eq(
  $$SELECT inserted_count, skipped_count FROM public.import_statement_items(
      (SELECT id FROM public.statement_sources), 'nov.csv',
      '[{"entry_type":"expense","item_date":"2026-11-05","payee":"AWS","amount":990},
        {"entry_type":"expense","item_date":"2026-11-06","payee":"カフェ","amount":500},
        {"entry_type":"expense","item_date":"2026-11-06","payee":"カフェ","amount":500}]')$$,
  $$VALUES (3, 0)$$,
  '同じ内容の明細が 1 つのファイルに 2 行あれば、2 行とも取り込む');
SELECT results_eq(
  $$SELECT import_id, inserted_count, skipped_count, skipped_lines FROM public.import_statement_items(
      (SELECT id FROM public.statement_sources), 'nov.csv',
      '[{"entry_type":"expense","item_date":"2026-11-05","payee":"AWS","amount":990},
        {"entry_type":"expense","item_date":"2026-11-06","payee":"カフェ","amount":500},
        {"entry_type":"expense","item_date":"2026-11-06","payee":"カフェ","amount":500}]')$$,
  $$VALUES (NULL::bigint, 0, 3, ARRAY[1, 2, 3])$$,
  '同じファイルをもう一度取り込んでも増えない');
SELECT is((SELECT count(*) FROM public.statement_imports)::int, 1,
  '1 件も増えない取り込みは履歴に残さない');
SELECT results_eq(
  $$SELECT inserted_count, skipped_count, skipped_lines FROM public.import_statement_items(
      (SELECT id FROM public.statement_sources), 'dec.csv',
      '[{"entry_type":"expense","item_date":"2026-11-06","payee":"カフェ","amount":500},
        {"entry_type":"expense","item_date":"2026-12-01","payee":"文具","amount":1100},
        {"entry_type":"expense","item_date":"2026-12-02","payee":"書籍","amount":2200}]')$$,
  $$VALUES (2, 1, ARRAY[1])$$,
  '期間が重なるファイルは、新しい明細だけを取り込み、除いた行の位置を返す');
SELECT is(
  (SELECT imported_by_name FROM public.statement_imports WHERE file_name = 'dec.csv'), '経理',
  '取り込んだ人の氏名を記録する');
SELECT throws_ok(
  $$INSERT INTO public.statement_items (import_id, source_id, entry_type, item_date, payee, amount, occurrence)
    SELECT id, source_id, 'expense', '2026-11-01', 'x', 1, 1 FROM public.statement_imports LIMIT 1$$,
  '42501', NULL, '明細は関数を通さずに追加できない');
SELECT throws_ok(
  $$UPDATE public.statement_items SET amount = 1$$,
  '42501', NULL, '取り込んだ明細の金額は書き換えられない');

-- ===== register =====
SELECT is(public.register_statement_items(pg_temp.payload('AWS', '2026-11-05')), 1,
  '明細を経理追加収支に登録できる');
SELECT results_eq(
  $$SELECT e.category, e.expense_amount::int, e.entry_date, i.tax_rate::int
    FROM public.statement_items i JOIN public.extra_entries e ON e.id = i.extra_entry_id$$,
  $$VALUES ('通信費', 900, DATE '2026-11-05', 10)$$,
  '登録した経理追加収支と明細が結び付く');
SELECT throws_ok(
  $$SELECT public.register_statement_items(pg_temp.payload('AWS', '2026-11-05'))$$,
  'P0001', 'NOT_APPLIED', '登録済みの明細は二重に登録できない');
SELECT throws_ok(
  $$SELECT public.register_statement_items(
      pg_temp.payload('文具', '2026-12-01') || pg_temp.payload('AWS', '2026-11-05'))$$,
  'P0001', 'NOT_APPLIED', '1 件でも登録できなければエラーになる');
SELECT is((SELECT count(*) FROM public.extra_entries)::int, 1,
  '途中で失敗した登録は 1 件も残らない');
SELECT throws_ok(
  $$SELECT public.register_statement_items(jsonb_set(
      pg_temp.payload('文具', '2026-12-01'), '{0,entry_type}', '"income"'))$$,
  'P0001', 'NOT_APPLIED', '支出の明細を収入として登録できない');

-- ===== exclude =====
SELECT lives_ok($$UPDATE public.statement_items SET excluded_at = now() WHERE payee = '文具'$$,
  '明細を対象外にできる');
SELECT throws_ok(
  $$SELECT public.register_statement_items(pg_temp.payload('文具', '2026-12-01'))$$,
  'P0001', 'NOT_APPLIED', '対象外の明細は登録できない');
SELECT throws_ok(
  $$UPDATE public.statement_items SET excluded_at = now() WHERE payee = 'AWS'$$,
  '23514', NULL, '登録済みの明細は対象外にできない');

-- ===== closed month =====
SELECT lives_ok($$SELECT public.save_profit_loss_closing('2026-12-01', '[]'::jsonb)$$, '12 月を確定する');
SELECT throws_like(
  $$SELECT public.register_statement_items(pg_temp.payload('書籍', '2026-12-02'))$$,
  '%MONTH_CLOSED%', '確定済みの月には登録できない');
SELECT is((SELECT extra_entry_id FROM public.statement_items WHERE payee = '書籍'), NULL,
  '確定済みの月で拒否された明細は未処理のまま');
SELECT lives_ok($$SELECT public.register_statement_items(pg_temp.payload('書籍', '2027-01-01'))$$,
  '確定済みの月の明細も、日付を未確定の月に変えれば登録できる');

-- ===== undo import =====
SELECT throws_ok(
  $$UPDATE public.statement_items SET extra_entry_id = NULL WHERE payee = 'AWS'$$,
  'P0001', 'STATEMENT_ITEM_REGISTERED', '経理追加収支を残したまま明細との結び付きだけを外せない');
SELECT throws_ok(
  $$DELETE FROM public.statement_imports WHERE file_name = 'nov.csv'$$,
  'P0001', 'STATEMENT_ITEM_REGISTERED', '登録済みの明細がある取り込みは取り消せない');
SELECT lives_ok($$DELETE FROM public.extra_entries WHERE description = 'AWS'$$,
  '登録した経理追加収支を削除できる');
SELECT is(
  (SELECT count(*) FROM public.statement_items
    WHERE payee = 'AWS' AND extra_entry_id IS NULL AND excluded_at IS NULL)::int, 1,
  '経理追加収支を削除すると、明細は取り込み箱に戻る');
SELECT lives_ok($$DELETE FROM public.statement_imports WHERE file_name = 'nov.csv'$$,
  '登録済みの明細がなければ取り込みを取り消せる');
SELECT is((SELECT count(*) FROM public.statement_items WHERE payee IN ('AWS', 'カフェ'))::int, 0,
  '取り込みを取り消すと、その回の明細が消える');

-- ===== teamleader: nothing =====
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.statement_items)::int, 0, 'チームリーダーは明細を読めない');
SELECT is((SELECT count(*) FROM public.statement_sources)::int, 0, 'チームリーダーは取り込み元を読めない');
SELECT throws_ok(
  $$SELECT * FROM public.import_statement_items(1, 'x.csv', '[]')$$,
  '42501', 'FORBIDDEN', 'チームリーダーは取り込めない');
SELECT throws_ok(
  $$SELECT public.register_statement_items('[{"item_id":1,"entry_type":"expense"}]')$$,
  'P0001', 'NOT_APPLIED', 'チームリーダーは登録できない');

RESET ROLE;
SELECT ok(NOT has_table_privilege('anon', 'public.statement_items', 'SELECT'), 'anon は明細を読めない');
SELECT ok(
  NOT has_function_privilege('anon', 'public.import_statement_items(bigint, text, jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.register_statement_items(jsonb)', 'EXECUTE'),
  'anon は取り込み・登録の関数を実行できない');

SELECT * FROM finish();
ROLLBACK;
