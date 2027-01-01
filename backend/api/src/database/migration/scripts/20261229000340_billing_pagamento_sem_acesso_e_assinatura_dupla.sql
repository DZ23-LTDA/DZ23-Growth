-- Migração para a frente, na transação do motor. Não altera dado.
--
-- 1. public.webhook_events: a administração master (transação com dz23.platform_actor_id) passa a ler também o checkout pago cujo acesso
--    não foi liberado (status 'failed'), para liberar de novo. Os outros avisos que falharam continuam fora da leitura dela.
-- 2. public.billing_duplicate_subscriptions: empresas com mais de uma assinatura cobrando na Stripe, para a administração master resolver com o
--    cliente. Só responde no escopo de plataforma; devolve a empresa e os ids das assinaturas, nada mais.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_release_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_RELEASE_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_release_role$;

CREATE POLICY webhook_events_platform_failed_checkout_select ON public.webhook_events FOR SELECT TO dz23_app
  USING (NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'::text, true)), ''::text) IS NOT NULL
         AND status = 'failed' AND event_type = 'checkout.session.completed');

CREATE FUNCTION public.billing_duplicate_subscriptions() RETURNS TABLE(company_id text, company_name text, stripe_subscription_ids text[])
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  SELECT s.company_id::text, pg_catalog.max(c.name)::text, pg_catalog.array_agg(s.stripe_subscription_id::text ORDER BY s.created_at, s.id)
  FROM public.subscriptions s
  LEFT JOIN public.companies c ON c.id::text = s.company_id AND c.tenant_id::text = s.tenant_id
  WHERE s.deleted_at IS NULL AND s.stripe_subscription_id IS NOT NULL AND NOT s.cancel_at_period_end
    AND s.status IN ('active', 'trialing', 'past_due', 'unpaid', 'paused')
  GROUP BY s.tenant_id, s.company_id
  HAVING pg_catalog.count(*) > 1
  ORDER BY pg_catalog.max(s.created_at) DESC, s.company_id
  LIMIT 20;
END
$function$;
REVOKE ALL ON FUNCTION public.billing_duplicate_subscriptions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_duplicate_subscriptions() TO dz23_app;

SET LOCAL search_path TO DEFAULT;
