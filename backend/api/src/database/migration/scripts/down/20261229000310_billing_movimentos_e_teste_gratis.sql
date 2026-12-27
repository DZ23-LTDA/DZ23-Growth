-- Desfaz a 20261229000310. Recusa se houver estorno, contestação ou teste já usado: apagar devolveria acesso a quem recebeu o
-- dinheiro de volta e um segundo teste grátis a quem já usou.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_movements_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_MOVEMENTS_DOWN_ROLE:%', CURRENT_USER;
  END IF;
  LOCK TABLE public.billing_payment_movements, public.billing_trial_claims IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.billing_payment_movements) THEN
    RAISE EXCEPTION 'DZ23_BILLING_MOVEMENTS_DOWN_HAS_MOVEMENTS' USING HINT = 'Há pagamentos, estornos ou contestações registrados.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.billing_trial_claims) THEN
    RAISE EXCEPTION 'DZ23_BILLING_MOVEMENTS_DOWN_HAS_TRIALS' USING HINT = 'Há testes grátis registrados.';
  END IF;
END
$billing_movements_down$;

DROP FUNCTION public.billing_group_usage(text, text, text[]);
DROP FUNCTION public.billing_subscribed_company_ids();
DROP TABLE public.billing_trial_claims;
DROP TABLE public.billing_payment_movements;

SET LOCAL search_path TO DEFAULT;
