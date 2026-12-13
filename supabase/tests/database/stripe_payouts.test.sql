-- pgTAP tests for stripe_payouts / stripe_payout_transactions (read-only for admin / accounting;
-- writes only via service role), upsert_stripe_payout, and stripe_payments.tax in upsert_stripe_payment.
-- Run: supabase test db (local Supabase running; docs/testing.md 3.8)
BEGIN;
SELECT plan(35);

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

-- ===== upsert_stripe_payment: tax (as postgres, standing in for the service role) =====
SELECT public.upsert_stripe_payment(
  '{"source_type":"checkout_session","source_id":"cs_1","kind":"one_time","payment_intent_id":"pi_1",
    "charge_id":"ch_1","amount":5500,"fee":200,"tax":500,"currency":"jpy",
    "paid_at":"2026-12-01T01:00:00Z","livemode":false}'::jsonb, '[]'::jsonb);
SELECT is((SELECT tax FROM public.stripe_payments WHERE source_id = 'cs_1'), 500::bigint, 'Stripe の税額を保存する');
SELECT public.upsert_stripe_payment(
  '{"source_type":"checkout_session","source_id":"cs_1","kind":"one_time","payment_intent_id":"pi_1",
    "charge_id":"ch_1","amount":5500,"fee":null,"tax":null,"currency":"jpy",
    "paid_at":"2026-12-01T01:00:00Z","livemode":false}'::jsonb, '[]'::jsonb);
SELECT is((SELECT tax FROM public.stripe_payments WHERE source_id = 'cs_1'), NULL::bigint, '税額は再送の内容で上書きする（NULL = Stripe の税額なし）');
SELECT is((SELECT fee FROM public.stripe_payments WHERE source_id = 'cs_1'), 200::bigint, '手数料は従来どおり NULL の再送で既存値を残す');
SELECT throws_ok(
  $$SELECT public.upsert_stripe_payment(
    '{"source_type":"invoice","source_id":"in_neg","kind":"one_time","amount":100,"tax":-1,"currency":"jpy",
      "paid_at":"2026-12-01T00:00:00Z","livemode":false}'::jsonb, '[]'::jsonb)$$,
  '23514', NULL, '負の税額は CHECK で拒否される');

-- ===== upsert_stripe_payout =====
SELECT public.upsert_stripe_payout(
  '{"id":"po_1","amount":4800,"currency":"jpy","status":"in_transit","automatic":true,
    "reconciliation_status":"in_progress","arrival_at":"2027-01-01T00:00:00Z",
    "stripe_created_at":"2026-12-31T00:00:00Z","failure_message":null,"livemode":false}'::jsonb,
  NULL);
SELECT is((SELECT count(*) FROM public.stripe_payouts)::int, 1, '入金が 1 件登録される');
SELECT is((SELECT transactions_synced_at FROM public.stripe_payouts), NULL::timestamptz, '内訳を渡さなければ未取得のまま');

SELECT public.upsert_stripe_payout(
  '{"id":"po_1","amount":4800,"currency":"jpy","status":"paid","automatic":true,
    "reconciliation_status":"completed","arrival_at":"2027-01-01T00:00:00Z",
    "stripe_created_at":"2026-12-31T00:00:00Z","failure_message":null,"livemode":false}'::jsonb,
  '[{"id":"txn_1","type":"charge","reporting_category":"charge","amount":5000,"fee":200,"net":4800,
     "source_id":"ch_1","charge_id":"ch_1","description":null,
     "transacted_at":"2026-12-01T01:00:00Z"},
    {"id":"txn_2","type":"adjustment","reporting_category":"other_adjustment","amount":0,"fee":0,"net":0,
     "source_id":"adj_1","charge_id":null,"description":"調整",
     "transacted_at":"2026-12-02T01:00:00Z"}]'::jsonb);
SELECT is((SELECT status FROM public.stripe_payouts WHERE id = 'po_1'), 'paid', '再送で入金の状態を更新する');
SELECT is((SELECT count(*) FROM public.stripe_payout_transactions)::int, 2, '内訳が 2 件登録される');
SELECT isnt((SELECT transactions_synced_at FROM public.stripe_payouts), NULL::timestamptz, '内訳の取得日時が入る');

-- A later status-only event (NULL) keeps the list; a new list replaces it.
SELECT public.upsert_stripe_payout(
  '{"id":"po_1","amount":4800,"currency":"jpy","status":"paid","automatic":true,
    "reconciliation_status":"completed","arrival_at":"2027-01-01T00:00:00Z",
    "stripe_created_at":"2026-12-31T00:00:00Z","failure_message":null,"livemode":false}'::jsonb,
  NULL);
SELECT is((SELECT count(*) FROM public.stripe_payout_transactions)::int, 2, '内訳を渡さない再送では内訳を残す');
SELECT isnt((SELECT transactions_synced_at FROM public.stripe_payouts), NULL::timestamptz, '内訳を渡さない再送でも取得日時を残す');
-- PostgREST may pass a JSON null instead of SQL NULL; it must mean the same.
SELECT public.upsert_stripe_payout(
  '{"id":"po_1","amount":4800,"currency":"jpy","status":"paid","automatic":true,
    "reconciliation_status":"completed","arrival_at":"2027-01-01T00:00:00Z",
    "stripe_created_at":"2026-12-31T00:00:00Z","failure_message":null,"livemode":false}'::jsonb,
  'null'::jsonb);
SELECT is((SELECT count(*) FROM public.stripe_payout_transactions)::int, 2, 'JSON の null を渡しても内訳を残す');
SELECT public.upsert_stripe_payout(
  '{"id":"po_1","amount":4800,"currency":"jpy","status":"paid","automatic":true,
    "reconciliation_status":"completed","arrival_at":"2027-01-01T00:00:00Z",
    "stripe_created_at":"2026-12-31T00:00:00Z","failure_message":null,"livemode":false}'::jsonb,
  '[{"id":"txn_1","type":"charge","reporting_category":"charge","amount":5000,"fee":200,"net":4800,
     "source_id":"ch_1","charge_id":"ch_1","description":null,
     "transacted_at":"2026-12-01T01:00:00Z"}]'::jsonb);
SELECT is((SELECT count(*) FROM public.stripe_payout_transactions)::int, 1, '内訳は再送の内容で置き換わる');

-- A transaction listed under another payout moves there (latest sync wins).
SELECT public.upsert_stripe_payout(
  '{"id":"po_2","amount":4800,"currency":"jpy","status":"paid","automatic":true,
    "reconciliation_status":"completed","arrival_at":"2027-02-01T00:00:00Z",
    "stripe_created_at":"2027-01-31T00:00:00Z","failure_message":null,"livemode":false}'::jsonb,
  '[{"id":"txn_1","type":"charge","reporting_category":"charge","amount":5000,"fee":200,"net":4800,
     "source_id":"ch_1","charge_id":"ch_1","description":null,
     "transacted_at":"2026-12-01T01:00:00Z"}]'::jsonb);
SELECT is((SELECT payout_id FROM public.stripe_payout_transactions WHERE id = 'txn_1'), 'po_2', '別の入金に載った取引はその入金に移る');
SELECT is((SELECT count(*) FROM public.stripe_payout_transactions WHERE payout_id = 'po_1')::int, 0, '移った取引は元の入金から消える');
-- Back to po_1 for the role checks below.
DELETE FROM public.stripe_payouts WHERE id = 'po_2';
INSERT INTO public.stripe_payout_transactions (id, payout_id, type, reporting_category, amount, fee, net,
    source_id, charge_id, transacted_at)
  VALUES ('txn_1', 'po_1', 'charge', 'charge', 5000, 200, 4800, 'ch_1', 'ch_1', '2026-12-01T01:00:00Z');

SELECT throws_ok(
  $$SELECT public.upsert_stripe_payout(
    '{"id":"po_usd","amount":1,"currency":"usd","status":"paid","automatic":true,
      "reconciliation_status":"completed","arrival_at":"2027-01-01T00:00:00Z",
      "stripe_created_at":"2026-12-31T00:00:00Z","livemode":false}'::jsonb, NULL)$$,
  '23514', NULL, 'JPY 以外の入金は CHECK で拒否される');
SELECT throws_ok(
  $$SELECT public.upsert_stripe_payout(
    '{"id":"po_x","amount":1,"currency":"jpy","status":"paid","automatic":true,
      "reconciliation_status":"completed","arrival_at":"2027-01-01T00:00:00Z",
      "stripe_created_at":"2026-12-31T00:00:00Z","livemode":false}'::jsonb, '{}'::jsonb)$$,
  '22023', NULL, '内訳が配列でも NULL でもなければ拒否される');

SELECT ok(
  NOT has_function_privilege('authenticated', 'public.upsert_stripe_payout(jsonb, jsonb)', 'EXECUTE'),
  'authenticated は upsert_stripe_payout を実行できない');
SELECT ok(
  has_function_privilege('service_role', 'public.upsert_stripe_payout(jsonb, jsonb)', 'EXECUTE'),
  'service_role は upsert_stripe_payout を実行できる');

-- ===== accounting =====
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-1111-1111-111111111111","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.stripe_payouts)::int, 1, 'accounting は入金を閲覧できる');
SELECT is((SELECT count(*) FROM public.stripe_payout_transactions)::int, 1, 'accounting は入金の内訳を閲覧できる');
SELECT throws_ok(
  $$UPDATE public.stripe_payouts SET amount = 1$$,
  '42501', NULL, 'accounting は入金を更新できない');
SELECT throws_ok(
  $$INSERT INTO public.stripe_payouts (id, amount, currency, status, automatic, reconciliation_status,
      arrival_at, stripe_created_at, livemode)
    VALUES ('po_x', 1, 'jpy', 'paid', true, 'completed', now(), now(), false)$$,
  '42501', NULL, 'accounting は入金を追加できない');
SELECT throws_ok(
  $$DELETE FROM public.stripe_payouts$$,
  '42501', NULL, 'accounting は入金を削除できない');
SELECT throws_ok(
  $$UPDATE public.stripe_payout_transactions SET amount = 1$$,
  '42501', NULL, 'accounting は入金の内訳を更新できない');
SELECT throws_ok(
  $$DELETE FROM public.stripe_payout_transactions$$,
  '42501', NULL, 'accounting は入金の内訳を削除できない');

-- ===== admin =====
SELECT set_config('request.jwt.claims', '{"sub":"55555555-5555-5555-5555-555555555555","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.stripe_payouts)::int, 1, 'admin は入金を閲覧できる');
SELECT is((SELECT count(*) FROM public.stripe_payout_transactions)::int, 1, 'admin は入金の内訳を閲覧できる');
SELECT throws_ok(
  $$UPDATE public.stripe_payouts SET amount = 1$$,
  '42501', NULL, 'admin は入金を更新できない');
SELECT throws_ok(
  $$DELETE FROM public.stripe_payout_transactions$$,
  '42501', NULL, 'admin は入金の内訳を削除できない');

-- ===== teamleader (public + flag) =====
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-2222-2222-222222222222","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.stripe_payouts)::int, 0, 'teamleader は入金を閲覧できない');
SELECT is((SELECT count(*) FROM public.stripe_payout_transactions)::int, 0, 'teamleader は入金の内訳を閲覧できない');

-- ===== public =====
SELECT set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-4444-444444444444","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.stripe_payouts)::int, 0, 'public は入金を閲覧できない');
SELECT is((SELECT count(*) FROM public.stripe_payout_transactions)::int, 0, 'public は入金の内訳を閲覧できない');

-- ===== anon =====
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok(
  $$SELECT count(*) FROM public.stripe_payout_transactions$$,
  '42501', NULL, 'anon はテーブル権限がなく閲覧できない');

SELECT * FROM finish();
ROLLBACK;
