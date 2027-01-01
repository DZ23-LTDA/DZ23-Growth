-- Desfaz a 20261229000380. Recusa enquanto houver contestação com a data: sem ela, os dias devolvidos ao cliente sairiam da conta.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_dispute_opened_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_DISPUTE_OPENED_DOWN_ROLE:%', CURRENT_USER;
  END IF;
  LOCK TABLE public.billing_payment_movements IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.billing_payment_movements WHERE opened_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_BILLING_DISPUTE_OPENED_DOWN_IN_USE' USING HINT = 'Guarde as datas das contestações antes de desfazer.';
  END IF;
END
$billing_dispute_opened_down$;

ALTER TABLE public.billing_payment_movements DROP COLUMN opened_at;

SET LOCAL search_path TO DEFAULT;
