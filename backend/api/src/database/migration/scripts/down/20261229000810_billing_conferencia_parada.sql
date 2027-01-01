-- Reversão manual da 20261229000810 (não roda no motor). Perde só a hora da última conferência que terminou; a vez de cada empresa continua.
-- Recusa enquanto uma assinatura em curso estiver há mais de 2 dias sem conferência: sem a coluna, o alerta aberto sumiria.
-- Antes: volte o código da API e do worker para a versão anterior, que não usa a coluna nem a função.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_check_delay_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_CHECK_DELAY_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.billing_payment_checks AS k
               JOIN public.subscriptions AS s ON s.tenant_id::text = k.tenant_id AND s.company_id::text = k.company_id
              WHERE k.confirmed_at < pg_catalog.now() - interval '2 days' AND s.deleted_at IS NULL
                AND s.stripe_subscription_id IS NOT NULL AND s.status NOT IN ('canceled', 'incomplete_expired')) THEN
    RAISE EXCEPTION 'DZ23_BILLING_CHECK_DELAY_DOWN_IN_USE' USING HINT = 'Há empresa sem a conferência diária. Resolva o alerta antes de desfazer.';
  END IF;
END
$billing_check_delay_down$;

DROP FUNCTION public.billing_payment_check_delay(integer);
ALTER TABLE public.billing_payment_checks DROP COLUMN confirmed_at;

SET LOCAL search_path TO DEFAULT;
