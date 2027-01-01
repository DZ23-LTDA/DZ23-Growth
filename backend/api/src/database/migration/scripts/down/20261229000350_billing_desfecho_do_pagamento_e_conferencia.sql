-- Desfaz a 20261229000350. Recusa enquanto houver desfecho registrado: ele é a prova do que foi feito com um pagamento.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_closure_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_CLOSURE_DOWN_ROLE:%', CURRENT_USER;
  END IF;
  LOCK TABLE public.webhook_events IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.webhook_events WHERE resolution IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_BILLING_CLOSURE_DOWN_HAS_RESOLUTIONS' USING HINT = 'Guarde os desfechos registrados antes de desfazer.';
  END IF;
END
$billing_closure_down$;

DROP FUNCTION dz23_private.list_companies_for_payment_check(integer);
DROP FUNCTION public.billing_close_unreleased_payment(text, text, text);
DROP FUNCTION public.billing_unreleased_payments(integer, integer);
DROP INDEX public.idx_webhook_events_checkout_session;
ALTER TABLE public.webhook_events
  DROP CONSTRAINT webhook_events_resolution_check,
  DROP COLUMN resolved_at,
  DROP COLUMN resolved_by,
  DROP COLUMN resolution_reason,
  DROP COLUMN resolution,
  DROP COLUMN checkout_session_id;

SET LOCAL search_path TO DEFAULT;
