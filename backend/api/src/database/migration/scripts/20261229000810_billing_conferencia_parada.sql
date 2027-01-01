-- Migração para a frente, na transação do motor. Não altera dado.
--
-- 1. billing_payment_checks.confirmed_at: a última conferência da empresa que terminou. checked_at só diz que a vez dela passou, mesmo sem
--    resposta da Stripe.
-- 2. billing_payment_check_delay: quantas empresas passaram do prazo sem conferência terminada, e desde quando está a mais antiga, para a
--    administração master. São as mesmas assinaturas da vez diária de list_companies_for_payment_check. Só responde no escopo de plataforma.
--
-- Reversão manual: scripts/down/20261229000810_billing_conferencia_parada.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_check_delay_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_CHECK_DELAY_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_check_delay_role$;

ALTER TABLE public.billing_payment_checks ADD COLUMN confirmed_at timestamp with time zone;

CREATE FUNCTION public.billing_payment_check_delay(p_days integer) RETURNS TABLE(companies integer, since timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  SELECT pg_catalog.count(*)::integer, pg_catalog.min(late.since)
  FROM (
    SELECT COALESCE(k.confirmed_at, pg_catalog.min(s.created_at)) AS since
    FROM public.subscriptions s
    LEFT JOIN public.billing_payment_checks k ON k.tenant_id = s.tenant_id::text AND k.company_id = s.company_id::text
    WHERE s.deleted_at IS NULL AND s.stripe_subscription_id IS NOT NULL
      AND (s.status NOT IN ('canceled', 'incomplete_expired') OR s.paid_until > pg_catalog.now()
           OR EXISTS (SELECT 1 FROM public.billing_payment_movements m
                      WHERE m.stripe_subscription_id = s.stripe_subscription_id AND m.kind = 'dispute' AND m.blocks AND m.settled IS NOT TRUE))
    GROUP BY s.tenant_id, s.company_id, k.confirmed_at
  ) late
  WHERE late.since < pg_catalog.now() - pg_catalog.make_interval(days => p_days);
END
$function$;
REVOKE ALL ON FUNCTION public.billing_payment_check_delay(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_payment_check_delay(integer) TO dz23_app;

SET LOCAL search_path TO DEFAULT;
