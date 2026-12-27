-- Desfaz a 20261229000320. Recusa se houver pausa registrada: apagar faria a rotina gerar de uma vez o que o dono não confirmou.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_pauses_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_PAUSES_DOWN_ROLE:%', CURRENT_USER;
  END IF;
  LOCK TABLE public.billing_generation_pauses IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.billing_generation_pauses) THEN
    RAISE EXCEPTION 'DZ23_BILLING_PAUSES_DOWN_HAS_PAUSES' USING HINT = 'Há pausas de geração registradas.';
  END IF;
END
$billing_pauses_down$;

DROP TABLE public.billing_generation_pauses;
DROP POLICY billing_trial_claims_app_count ON public.billing_trial_claims;
ALTER TABLE public.billing_trial_claims
  DROP CONSTRAINT billing_trial_claims_limit_hmac_check,
  DROP COLUMN domain_hmac,
  DROP COLUMN origin_hmac;
ALTER TABLE public.billing_payment_movements DROP COLUMN settled;

SET LOCAL search_path TO DEFAULT;
