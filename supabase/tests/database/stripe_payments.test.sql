-- pgTAP tests for stripe_* tables (read-only for admin / accounting; writes only via service role)
-- and upsert_stripe_payment.
-- Run: supabase test db (local Supabase running; docs/testing.md 3.8)
BEGIN;
SELECT plan(25);

INSERT INTO auth.users (id, email) VALUES
  ('11111111-1111-1111-1111-111111111111', 'acc@example.com'),
  ('22222222-2222-2222-2222-222222222222', 'tl@example.com'),
  ('44444444-4444-4444-4444-444444444444', 'pub@example.com'),
  ('55555555-5555-5555-5555-555555555555', 'adm@example.com');
INSERT INTO public.profiles (user_id, email, name, class, team) VALUES
  ('11111111-1111-1111-1111-111111111111', 'acc@example.com', '経理', 'accounting', NULL),
  ('22222222-2222-2222-2222-222222222222', 'tl@example.com', 'リーダー', 'public', 'Aチーム'),
  ('44444444-4444-4444-4444-444444444444', 'pub@example.com', '一般', 'public', NULL),
  ('55555555-5555-5555-5555-555555555555', 'adm@example.com', '管理者', 'admin', NULL);
UPDATE public.profiles SET is_teamleader = true WHERE email = 'tl@example.com';

-- ===== upsert_stripe_payment (as postgres, standing in for the service role) =====
SELECT public.upsert_stripe_payment(
  '{"source_type":"checkout_session","source_id":"cs_1","kind":"one_time","payment_intent_id":"pi_1",
    "charge_id":"ch_1","customer_id":"cus_1","customer_name":"山田","amount":5000,"fee":180,
    "currency":"jpy","paid_at":"2026-12-01T01:00:00Z","livemode":false}'::jsonb,
  '[{"product_id":"prod_1","price_id":"price_1","name":"プログラミング体験会支援","quantity":1,"amount":3000},
    {"product_id":"prod_2","price_id":"price_2","name":"教材","quantity":2,"amount":2000}]'::jsonb);

SELECT is((SELECT count(*) FROM public.stripe_payments)::int, 1, '決済が 1 件登録される');
SELECT is((SELECT count(*) FROM public.stripe_payment_items)::int, 2, '明細が 2 件登録される');
SELECT is(
  (SELECT array_agg(name ORDER BY line_no) FROM public.stripe_payment_items),
  ARRAY['プログラミング体験会支援', '教材'],
  '明細は配列の順に line_no が振られる');

-- Redelivery: same source, fee / name unknown this time, one item fewer.
SELECT public.upsert_stripe_payment(
  '{"source_type":"checkout_session","source_id":"cs_1","kind":"one_time","payment_intent_id":"pi_1",
    "charge_id":"ch_1","customer_id":"cus_1","customer_name":null,"amount":5000,"fee":null,
    "currency":"jpy","paid_at":"2026-12-01T01:00:00Z","livemode":false}'::jsonb,
  '[{"product_id":"prod_1","price_id":"price_1","name":"プログラミング体験会支援","quantity":1,"amount":5000}]'::jsonb);

SELECT is((SELECT count(*) FROM public.stripe_payments)::int, 1, '再送しても決済は重複しない');
SELECT is((SELECT fee FROM public.stripe_payments WHERE source_id = 'cs_1'), 180::bigint, '手数料が NULL の再送では既存の手数料を残す');
SELECT is((SELECT customer_name FROM public.stripe_payments WHERE source_id = 'cs_1'), '山田', '氏名が NULL の再送では既存の氏名を残す');
SELECT is((SELECT count(*) FROM public.stripe_payment_items)::int, 1, '明細は再送の内容で置き換わる');

SELECT throws_ok(
  $$SELECT public.upsert_stripe_payment(
    '{"source_type":"invoice","source_id":"in_usd","kind":"one_time","amount":100,"currency":"usd",
      "paid_at":"2026-12-01T00:00:00Z","livemode":false}'::jsonb, '[]'::jsonb)$$,
  '23514', NULL, 'JPY 以外の通貨は CHECK で拒否される');
SELECT throws_ok(
  $$SELECT public.upsert_stripe_payment(
    '{"source_type":"invoice","source_id":"in_x","kind":"one_time","amount":100,"currency":"jpy",
      "paid_at":"2026-12-01T00:00:00Z","livemode":false}'::jsonb, '{}'::jsonb)$$,
  '22023', NULL, '明細が配列でなければ拒否される');

SELECT throws_ok(
  $$SELECT public.upsert_stripe_payment(
    '{"source_type":"invoice","source_id":"in_dup","kind":"one_time","payment_intent_id":"pi_1",
      "amount":5000,"currency":"jpy","paid_at":"2026-12-01T00:00:00Z","livemode":false}'::jsonb, '[]'::jsonb)$$,
  '23505', NULL, '同じ PaymentIntent を別の所属先で二重に登録できない');

INSERT INTO public.stripe_refunds (id, payment_id, amount, status, refunded_at, livemode)
  SELECT 're_1', id, 1000, 'succeeded', '2026-12-02T00:00:00Z', false FROM public.stripe_payments;
INSERT INTO public.stripe_disputes (id, payment_id, amount, status, disputed_at, livemode)
  SELECT 'dp_1', id, 5000, 'needs_response', '2026-12-03T00:00:00Z', false FROM public.stripe_payments;
INSERT INTO public.stripe_events (id, type, livemode, stripe_created_at, status)
  VALUES ('evt_1', 'checkout.session.completed', false, '2026-12-01T01:00:00Z', 'processed');

SELECT ok(
  NOT has_function_privilege('authenticated', 'public.upsert_stripe_payment(jsonb, jsonb)', 'EXECUTE'),
  'authenticated は upsert_stripe_payment を実行できない');
SELECT ok(
  has_function_privilege('service_role', 'public.upsert_stripe_payment(jsonb, jsonb)', 'EXECUTE'),
  'service_role は upsert_stripe_payment を実行できる');

-- ===== accounting =====
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);

SELECT is((SELECT count(*) FROM public.stripe_payments)::int, 1, 'accounting は決済を閲覧できる');
SELECT is((SELECT count(*) FROM public.stripe_payment_items)::int, 1, 'accounting は明細を閲覧できる');
SELECT is((SELECT count(*) FROM public.stripe_refunds)::int, 1, 'accounting は返金を閲覧できる');
SELECT is((SELECT count(*) FROM public.stripe_disputes)::int, 1, 'accounting はチャージバックを閲覧できる');
SELECT is((SELECT count(*) FROM public.stripe_events)::int, 1, 'accounting は受信記録を閲覧できる');
SELECT throws_ok(
  $$UPDATE public.stripe_payments SET amount = 1$$,
  '42501', NULL, 'accounting は決済を更新できない');
SELECT throws_ok(
  $$DELETE FROM public.stripe_refunds$$,
  '42501', NULL, 'accounting は返金を削除できない');
SELECT throws_ok(
  $$INSERT INTO public.stripe_events (id, type, livemode, stripe_created_at, status)
    VALUES ('evt_x', 'x', false, now(), 'processed')$$,
  '42501', NULL, 'accounting は受信記録を追加できない');

-- ===== admin =====
SELECT set_config('request.jwt.claims', '{"sub":"55555555-5555-5555-5555-555555555555","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.stripe_payments)::int, 1, 'admin は決済を閲覧できる');

-- ===== teamleader (public + flag) =====
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.stripe_payments)::int, 0, 'teamleader は決済を閲覧できない');
SELECT is((SELECT count(*) FROM public.stripe_payment_items)::int, 0, 'teamleader は明細を閲覧できない');

-- ===== public =====
SELECT set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-4444-444444444444","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.stripe_payments)::int, 0, 'public は決済を閲覧できない');

-- ===== anon =====
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$SELECT count(*) FROM public.stripe_payments$$,
  '42501', NULL, 'anon はテーブル権限がなく閲覧できない');

SELECT * FROM finish();
ROLLBACK;
