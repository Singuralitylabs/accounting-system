-- pgTAP tests for Stripe team / matter routing (migration 48): stripe_item_mappings /
-- stripe_payment_assignments RLS, get_stripe_pl_payments and the Stripe closing line types.
-- Run: supabase test db (local Supabase running; docs/testing.md 3.8)
BEGIN;
SELECT plan(28);

INSERT INTO auth.users (id, email) VALUES
  ('11111111-1111-1111-1111-111111111111', 'acc@example.com'),
  ('22222222-2222-2222-2222-222222222222', 'tl@example.com'),
  ('44444444-4444-4444-4444-444444444444', 'pub@example.com');
INSERT INTO public.profiles (user_id, email, name, class, team) VALUES
  ('11111111-1111-1111-1111-111111111111', 'acc@example.com', '経理', 'accounting', NULL),
  ('22222222-2222-2222-2222-222222222222', 'tl@example.com', 'リーダー', 'public', 'Aチーム'),
  ('44444444-4444-4444-4444-444444444444', 'pub@example.com', '一般', 'public', NULL);
UPDATE public.profiles SET is_teamleader = true WHERE email = 'tl@example.com';

INSERT INTO public.matters (title, category, team, user_id, start_date)
SELECT 'A案件', 'テスト', 'Aチーム', id, DATE '2026-11-01' FROM public.profiles WHERE email = 'tl@example.com';

-- Payment 1: paid in November, refunded in December. Payment 2: paid in October only.
SELECT public.upsert_stripe_payment(
  '{"source_type":"checkout_session","source_id":"cs_1","kind":"one_time","payment_intent_id":"pi_1",
    "customer_name":"山田","amount":5000,"fee":180,"currency":"jpy",
    "paid_at":"2026-11-10T01:00:00Z","livemode":false}'::jsonb,
  '[{"product_id":"prod_1","price_id":"price_1","name":"体験会","quantity":1,"amount":5000}]'::jsonb);
SELECT public.upsert_stripe_payment(
  '{"source_type":"checkout_session","source_id":"cs_2","kind":"one_time","payment_intent_id":"pi_2",
    "customer_name":"佐藤","amount":3000,"fee":null,"currency":"jpy",
    "paid_at":"2026-10-10T01:00:00Z","livemode":false}'::jsonb, '[]'::jsonb);
INSERT INTO public.stripe_refunds (id, payment_id, amount, status, refunded_at, livemode)
  SELECT 're_1', id, 1000, 'succeeded', '2026-12-02T00:00:00Z', false
  FROM public.stripe_payments WHERE source_id = 'cs_1';

-- ===== accounting: full write =====
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

SELECT lives_ok(
  $$INSERT INTO public.stripe_item_mappings (product_id, item_name, team, matter_id)
    SELECT 'prod_1', '体験会', 'Aチーム', id FROM public.matters WHERE title = 'A案件'$$,
  '経理担当者は振り分け表に登録できる');
SELECT lives_ok(
  $$INSERT INTO public.stripe_item_mappings (product_id, price_id, item_name, team)
    VALUES ('prod_1', 'price_1', '体験会', 'Bチーム')$$,
  '同じ商品でも価格単位の行は別に登録できる');
SELECT throws_ok(
  $$INSERT INTO public.stripe_item_mappings (product_id, item_name, team) VALUES ('prod_1', '体験会', 'Bチーム')$$,
  '23505', NULL, '同じ商品の商品単位の行は 1 つまで');
SELECT throws_ok(
  $$INSERT INTO public.stripe_item_mappings (product_id, price_id, item_name, team)
    VALUES ('prod_9', 'price_1', 'x', 'Bチーム')$$,
  '23505', NULL, '同じ価格の行は 1 つまで');
SELECT throws_ok(
  $$INSERT INTO public.stripe_item_mappings (product_id, item_name, team) VALUES ('prod_2', 'x', ' ')$$,
  '23514', NULL, 'チームは空にできない');
SELECT lives_ok(
  $$INSERT INTO public.stripe_payment_assignments (payment_id, team)
    SELECT id, 'Aチーム' FROM public.stripe_payments WHERE source_id = 'cs_2'$$,
  '経理担当者は決済単位で割り当てられる');
SELECT lives_ok(
  $$UPDATE public.stripe_payment_assignments SET team = 'Bチーム'$$,
  '経理担当者は割り当てを変更できる');

SELECT is(
  (SELECT count(*) FROM public.get_stripe_pl_payments('2026-11-30T15:00:00Z', '2026-12-31T15:00:00Z'))::int,
  1, '返金だけがある月にも、その決済が返る（12 月）');
SELECT is(
  (SELECT count(*) FROM public.get_stripe_pl_payments('2026-09-30T15:00:00Z', '2026-12-31T15:00:00Z'))::int,
  2, '期間内に決済があったものが返る（10〜12 月）');
SELECT is(
  (SELECT jsonb_array_length(refunds) FROM public.get_stripe_pl_payments('2026-10-31T15:00:00Z', '2026-11-30T15:00:00Z')),
  1, '決済の返金も一緒に返る');
SELECT is(
  (SELECT items->0->>'product_id' FROM public.get_stripe_pl_payments('2026-10-31T15:00:00Z', '2026-11-30T15:00:00Z')),
  'prod_1', '明細の商品 ID が返る');

-- ===== teamleader: read routing and statement source, no writes =====
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.stripe_item_mappings)::int, 2, 'チームリーダーは振り分け表を読める');
SELECT is((SELECT count(*) FROM public.stripe_payment_assignments)::int, 1, 'チームリーダーは決済単位の割り当てを読める');
SELECT is(
  (SELECT count(*) FROM public.get_stripe_pl_payments('2026-09-30T15:00:00Z', '2026-12-31T15:00:00Z'))::int,
  2, 'チームリーダーは損益計算書用の決済を取得できる');
SELECT is((SELECT count(*) FROM public.stripe_payments)::int, 0, 'チームリーダーは決済（顧客名）を直接は読めない');
SELECT throws_ok(
  $$INSERT INTO public.stripe_item_mappings (product_id, item_name, team) VALUES ('prod_3', 'x', 'Aチーム')$$,
  '42501', NULL, 'チームリーダーは振り分け表に登録できない');
UPDATE public.stripe_item_mappings SET team = 'Aチーム';
DELETE FROM public.stripe_payment_assignments;
SELECT is((SELECT count(*) FROM public.stripe_payment_assignments)::int, 1, 'チームリーダーは割り当てを削除できない');

-- ===== public: nothing =====
SELECT set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-4444-444444444444","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.stripe_item_mappings)::int, 0, '一般ユーザーは振り分け表を読めない');
SELECT is(
  (SELECT count(*) FROM public.get_stripe_pl_payments('2026-09-30T15:00:00Z', '2026-12-31T15:00:00Z'))::int,
  0, '一般ユーザーには損益計算書用の決済を返さない');

RESET ROLE;
SELECT is(
  (SELECT count(*) FROM public.stripe_item_mappings WHERE team = 'Bチーム')::int,
  1, 'チームリーダーの更新は反映されない');
SELECT ok(
  NOT has_function_privilege('anon', 'public.get_stripe_pl_payments(timestamptz, timestamptz)', 'EXECUTE'),
  'anon は get_stripe_pl_payments を実行できない');

-- Changing the matter's team moves the routing with it, also when the matter owner (who cannot
-- write the routing tables under RLS) edits it; deleting the matter then keeps that team.
UPDATE public.stripe_payment_assignments SET matter_id = (SELECT id FROM public.matters WHERE title = 'A案件');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);
UPDATE public.matters SET team = 'Cチーム' WHERE title = 'A案件';
RESET ROLE;
SELECT is(
  (SELECT team FROM public.stripe_item_mappings WHERE price_id IS NULL), 'Cチーム',
  '案件の所有者が案件のチームを変えると、その案件を指定した振り分け表のチームも変わる');
SELECT is(
  (SELECT team FROM public.stripe_payment_assignments), 'Cチーム',
  '案件の所有者が案件のチームを変えると、その案件を指定した決済単位の割り当てのチームも変わる');
DELETE FROM public.matters WHERE title = 'A案件';
SELECT is(
  (SELECT team FROM public.stripe_item_mappings WHERE price_id IS NULL), 'Cチーム',
  '案件を削除しても振り分け表のチームは残る（案件だけ外れる）');

-- ===== closing lines accept Stripe line types =====
INSERT INTO public.profit_loss_closings (target_month, closed_by, closed_by_name)
SELECT DATE '2026-11-01', id, name FROM public.profiles WHERE email = 'acc@example.com';
SELECT lives_ok(
  $$INSERT INTO public.profit_loss_closing_lines
      (closing_id, source_type, source_id, name, category, team, actual_amount)
    SELECT id, 'stripe_sale', 1, '体験会', 'Stripe', 'Aチーム', 5000 FROM public.profit_loss_closings$$,
  'Stripe の売上を確定明細に保存できる');
SELECT throws_ok(
  $$INSERT INTO public.profit_loss_closing_lines
      (closing_id, source_type, source_id, name, category, team, actual_amount)
    SELECT id, 'stripe_fee', 1, '体験会', 'Stripe', 'Aチーム', 180 FROM public.profit_loss_closings$$,
  '23514', NULL, 'Stripe 手数料の確定明細には費目が必要');
SELECT throws_ok(
  $$INSERT INTO public.profit_loss_closing_lines
      (closing_id, source_type, source_id, name, category, team, actual_amount, matter_id)
    SELECT id, 'stripe_refund', 1, '体験会', 'Stripe', 'Aチーム', -1000, 1 FROM public.profit_loss_closings$$,
  '23514', NULL, '案件 ID と案件名は揃って指定する');

-- apply_profit_loss_closing_diffs accepts Stripe lines (as accounting).
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);
SELECT is(
  (SELECT applied_count FROM public.apply_profit_loss_closing_diffs(
    DATE '2026-11-01',
    '[{"source_type":"stripe_fee","source_id":1,"name":"体験会","category":"Stripe","item":"支払手数料",
       "team":"Aチーム","actual_amount":180}]'::jsonb,
    '[{"source_type":"stripe_sale","source_id":1}]'::jsonb)),
  2, '確定後の変更の反映で Stripe の明細を追加・削除できる');

SELECT * FROM finish();
ROLLBACK;
